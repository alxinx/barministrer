//go:build windows

// Diagnostico del cajon monedero, sin navegador de por medio: manda el mismo
// pulso que web/src/lib/printer.js directo a la impresora. Sirve para separar
// "falla el software" de "falla la impresora, el cable o el cajon".
//
// Prueba dos caminos porque Barminister solo puede usar uno: Chrome (Web
// Serial) necesita un puerto COM, y muchas termicas USB en Windows existen
// solo como impresora instalada.
package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

var (
	winspool = syscall.NewLazyDLL("winspool.drv")
	kernel32 = syscall.NewLazyDLL("kernel32.dll")

	pEnumPrinters     = winspool.NewProc("EnumPrintersW")
	pOpenPrinter      = winspool.NewProc("OpenPrinterW")
	pClosePrinter     = winspool.NewProc("ClosePrinter")
	pStartDocPrinter  = winspool.NewProc("StartDocPrinterW")
	pEndDocPrinter    = winspool.NewProc("EndDocPrinter")
	pStartPagePrinter = winspool.NewProc("StartPagePrinter")
	pEndPagePrinter   = winspool.NewProc("EndPagePrinter")
	pWritePrinter     = winspool.NewProc("WritePrinter")

	pQueryDosDevice  = kernel32.NewProc("QueryDosDeviceW")
	pGetCommState    = kernel32.NewProc("GetCommState")
	pSetCommState    = kernel32.NewProc("SetCommState")
	pSetCommTimeouts = kernel32.NewProc("SetCommTimeouts")
)

type printerInfo2 struct {
	server, nombre, compartida, puerto, driver, comentario, ubicacion *uint16
	devMode                                                           uintptr
	sepFile, procesador, tipoDatos, parametros                        *uint16
	seguridad                                                         uintptr
	atributos, prioridad, prioridadDef, inicio, fin, estado           uint32
	trabajos, ppm                                                     uint32
}

type docInfo1 struct{ nombre, salida, tipo *uint16 }

type dcb struct {
	largo, baud, flags           uint32
	reservado, xonLim, xoffLim   uint16
	byteSize, parity, stopBits   byte
	xon, xoff, errorCh, eof, evt byte
	reservado1                   uint16
}

type destino struct {
	esCOM                  bool
	nombre, puerto, driver string
	trabajos               uint32
	offline                bool
	baud                   int
}

var (
	entrada = bufio.NewReader(os.Stdin)
	informe strings.Builder
)

func di(f string, a ...any) {
	s := fmt.Sprintf(f, a...) + "\n"
	fmt.Print(s)
	informe.WriteString(strings.ReplaceAll(s, "\n", "\r\n"))
}

func pregunta(texto string) string {
	fmt.Print(texto + " ")
	l, err := entrada.ReadString('\n')
	if err != nil && errors.Is(err, io.EOF) && l == "" {
		fmt.Println()
		os.Exit(1)
	}
	l = strings.TrimSpace(l)
	informe.WriteString(texto + " " + l + "\r\n")
	return l
}

func siNo(texto string) bool {
	for {
		switch strings.ToLower(pregunta(texto + " (s/n):")) {
		case "s", "si", "sí":
			return true
		case "n", "no":
			return false
		}
	}
}

func texto16(p *uint16) string {
	if p == nil {
		return ""
	}
	var u []uint16
	for q := unsafe.Pointer(p); *(*uint16)(q) != 0; q = unsafe.Add(q, 2) {
		u = append(u, *(*uint16)(q))
	}
	return syscall.UTF16ToString(u)
}

func impresoras() ([]destino, error) {
	const flags = 0x2 | 0x4 // locales y de red
	var falta, n uint32
	pEnumPrinters.Call(flags, 0, 2, 0, 0, uintptr(unsafe.Pointer(&falta)), uintptr(unsafe.Pointer(&n)))
	if falta == 0 {
		return nil, nil
	}
	// uint64 y no byte: el buffer se lee como estructuras con punteros.
	buf := make([]uint64, falta/8+1)
	ok, _, err := pEnumPrinters.Call(flags, 0, 2, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)*8),
		uintptr(unsafe.Pointer(&falta)), uintptr(unsafe.Pointer(&n)))
	if ok == 0 {
		return nil, err
	}
	var out []destino
	for _, p := range unsafe.Slice((*printerInfo2)(unsafe.Pointer(&buf[0])), n) {
		out = append(out, destino{
			nombre: texto16(p.nombre), puerto: texto16(p.puerto), driver: texto16(p.driver),
			trabajos: p.trabajos, offline: p.atributos&0x400 != 0 || p.estado&0x80 != 0,
		})
	}
	return out, nil
}

func puertosCOM() []destino {
	var out []destino
	buf := make([]uint16, 1024)
	for i := 1; i <= 256; i++ {
		nombre := "COM" + strconv.Itoa(i)
		p, _ := syscall.UTF16PtrFromString(nombre)
		n, _, _ := pQueryDosDevice.Call(uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
		if n != 0 {
			out = append(out, destino{esCOM: true, nombre: nombre, driver: syscall.UTF16ToString(buf), baud: 9600})
		}
	}
	return out
}

func enviarImpresora(nombre string, datos []byte) error {
	pn, err := syscall.UTF16PtrFromString(nombre)
	if err != nil {
		return err
	}
	var h uintptr
	if ok, _, err := pOpenPrinter.Call(uintptr(unsafe.Pointer(pn)), uintptr(unsafe.Pointer(&h)), 0); ok == 0 {
		return fmt.Errorf("no se pudo abrir la impresora: %w", err)
	}
	defer pClosePrinter.Call(h)

	doc, _ := syscall.UTF16PtrFromString("Prueba cajon")
	var ultimo error
	// RAW = los bytes pasan tal cual. Los drivers v4 no aceptan RAW y piden
	// XPS_PASS para lo mismo.
	for _, tipo := range []string{"RAW", "XPS_PASS"} {
		t, _ := syscall.UTF16PtrFromString(tipo)
		di1 := docInfo1{nombre: doc, tipo: t}
		if ok, _, err := pStartDocPrinter.Call(h, 1, uintptr(unsafe.Pointer(&di1))); ok == 0 {
			ultimo = fmt.Errorf("Windows no acepto el trabajo: %w", err)
			continue
		}
		pStartPagePrinter.Call(h)
		var escritos uint32
		ok, _, err := pWritePrinter.Call(h, uintptr(unsafe.Pointer(&datos[0])), uintptr(len(datos)), uintptr(unsafe.Pointer(&escritos)))
		pEndPagePrinter.Call(h)
		pEndDocPrinter.Call(h)
		if ok == 0 || int(escritos) != len(datos) {
			return fmt.Errorf("se escribieron %d de %d bytes: %w", escritos, len(datos), err)
		}
		return nil
	}
	return ultimo
}

func enviarCOM(puerto string, baud int, datos []byte) error {
	p, _ := syscall.UTF16PtrFromString(`\\.\` + puerto)
	h, err := syscall.CreateFile(p, syscall.GENERIC_READ|syscall.GENERIC_WRITE, 0, nil, syscall.OPEN_EXISTING, 0, 0)
	if err != nil {
		if errors.Is(err, syscall.ERROR_ACCESS_DENIED) {
			return errors.New("el puerto esta ocupado por otro programa. Cierra Chrome/Edge por completo e intenta de nuevo")
		}
		return fmt.Errorf("no se pudo abrir %s: %w", puerto, err)
	}
	defer syscall.CloseHandle(h)

	var d dcb
	d.largo = uint32(unsafe.Sizeof(d))
	if ok, _, err := pGetCommState.Call(uintptr(h), uintptr(unsafe.Pointer(&d))); ok == 0 {
		return fmt.Errorf("%s no responde como puerto serial: %w", puerto, err)
	}
	d.baud, d.byteSize, d.parity, d.stopBits = uint32(baud), 8, 0, 0
	// fBinary + DTR y RTS encendidos, sin control de flujo. Algunos puertos
	// virtuales no tienen DTR/RTS y rechazan la configuracion: ahi va sin ellos.
	d.flags = 0x1 | 1<<4 | 1<<12
	if ok, _, _ := pSetCommState.Call(uintptr(h), uintptr(unsafe.Pointer(&d))); ok == 0 {
		d.flags = 0x1
		if ok, _, err := pSetCommState.Call(uintptr(h), uintptr(unsafe.Pointer(&d))); ok == 0 {
			return fmt.Errorf("configuracion del puerto: %w", err)
		}
	}
	// Sin limite de escritura, una impresora apagada deja el programa colgado.
	tiempos := [5]uint32{0, 0, 0, 10, 3000}
	pSetCommTimeouts.Call(uintptr(h), uintptr(unsafe.Pointer(&tiempos[0])))

	var escritos uint32
	if err := syscall.WriteFile(h, datos, &escritos, nil); err != nil {
		return fmt.Errorf("fallo al escribir: %w", err)
	}
	if int(escritos) != len(datos) {
		return fmt.Errorf("el dispositivo solo recibio %d de %d bytes (apagado o no es la impresora)", escritos, len(datos))
	}
	time.Sleep(700 * time.Millisecond) // que salga todo antes de cerrar el puerto
	return nil
}

func (d destino) enviar(b []byte) error {
	// Un driver USB-serial malo puede no volver nunca, ni con los tiempos
	// limite de Windows: mejor un error claro que una ventana congelada.
	fin := make(chan error, 1)
	go func() {
		if d.esCOM {
			fin <- enviarCOM(d.nombre, d.baud, b)
		} else {
			fin <- enviarImpresora(d.nombre, b)
		}
	}()
	select {
	case err := <-fin:
		return err
	case <-time.After(12 * time.Second):
		return errors.New("no respondio en 12 segundos. Cierra este programa, apaga y prende la impresora, y vuelve a intentar")
	}
}

func (d destino) mandar(b []byte) bool {
	if err := d.enviar(b); err != nil {
		di("   ERROR: %v", err)
		return false
	}
	di("   Enviado.")
	return true
}

func tirilla() []byte {
	b := []byte{0x1b, 0x40}
	b = append(b, "PRUEBA BARMINISTER\nSi lees esto, la impresora\nrecibe los datos bien.\n\n\n\n\n"...)
	return append(b, 0x1d, 0x56, 0x01)
}

func probarTirilla(d *destino) bool {
	bauds := []int{0}
	if d.esCOM {
		bauds = []int{9600, 19200, 38400, 115200}
	}
	for _, baud := range bauds {
		if d.esCOM {
			d.baud = baud
			di("\nTirilla de prueba a velocidad %d", baud)
		} else {
			di("\nTirilla de prueba")
		}
		if !d.mandar(tirilla()) {
			return false
		}
		if siNo("   Salio el papel con el texto legible?") {
			return true
		}
	}
	if d.esCOM {
		d.baud = 9600
	}
	return false
}

type pulso struct {
	nombre   string
	bytes    []byte
	estandar bool // el mismo que manda Barminister
}

func probarCajon(d destino) *pulso {
	pulsos := []pulso{
		{"Pulso normal, pin 2 (el de Barminister)", []byte{0x1b, 0x70, 0, 0x19, 0xfa}, true},
		{"Pulso normal, pin 5 (el de Barminister)", []byte{0x1b, 0x70, 1, 0x19, 0xfa}, true},
		{"Pulso largo, pin 2", []byte{0x1b, 0x70, 0, 0x64, 0xfa}, false},
		{"Pulso largo, pin 5", []byte{0x1b, 0x70, 1, 0x64, 0xfa}, false},
		{"Pulso alterno, pin 2", []byte{0x10, 0x14, 1, 0, 2}, false},
		{"Pulso alterno, pin 5", []byte{0x10, 0x14, 1, 1, 2}, false},
	}
	di("\nLLAVE DEL CAJON: ponla en HORIZONTAL (apertura electrica) y sacala.")
	di("Vertical hacia abajo es bloqueado: ahi no abre con nada.")
	for i := range pulsos {
		p := &pulsos[i]
		di("\n[%d de %d] %s", i+1, len(pulsos), p.nombre)
		pregunta("   Cierra el cajon y presiona Enter")
		if !d.mandar(p.bytes) {
			continue
		}
		if siNo("   Se abrio el cajon?") {
			return p
		}
	}
	return nil
}

func resultado(d destino, papel bool, p *pulso) {
	di("\n================ RESULTADO ================")
	switch {
	case p == nil && !papel:
		di("No imprimio ni abrio el cajon por aqui.")
		di("- Puede ser la opcion equivocada: repite con otra de la lista.")
		di("- Si ninguna imprime: revisa que este prendida, con papel, el cable USB y el driver.")
		di("- Esto NO demuestra que el cajon este danado.")
	case p == nil:
		di("La impresora recibe datos, pero el cajon no abrio con ningun pulso.")
		di("Apunta a la parte fisica, no a Barminister. Revisa en este orden:")
		di("1. El cable del cajon va en la IMPRESORA (conector tipo telefono, DK o Cash Drawer).")
		di("2. La llave del cajon esta en horizontal (apertura electrica).")
		di("3. Prueba otro cable: los de telefono comunes suelen no servir.")
		di("4. El voltaje del cajon (12 o 24 V) corresponde al de la impresora.")
	default:
		di("El cajon, el cable y la impresora FUNCIONAN.")
		di("Abrio con: %s", p.nombre)
		if !d.esCOM {
			di("Pero abrio por el driver de Windows, y Barminister usa un puerto COM.")
			di("- Si la impresora no aparece como COM en la lista, Chrome no puede hablarle: esa es la causa.")
			di("- Si hay un COM en la lista, repite la prueba con ese.")
		} else {
			listo := true
			if d.baud != 9600 {
				listo = false
				di("- La impresora trabaja a %d y Barminister usa 9600: hay que ajustarlo.", d.baud)
			}
			if !p.estandar {
				listo = false
				di("- Barminister no manda este tipo de pulso: hay que agregarlo.")
			}
			if listo {
				di("Barminister deberia abrirlo: emparejalo en Chrome con el puerto %s y elige", d.nombre)
				di("el pin %d en Configuracion > Datos del bar > Impresora de tickets.", int(p.bytes[2])*3+2)
			}
		}
	}
	di("===========================================")
}

func guardar() {
	dir := "."
	if exe, err := os.Executable(); err == nil {
		dir = filepath.Dir(exe)
	}
	for _, d := range []string{dir, os.TempDir()} {
		ruta := filepath.Join(d, "resultado-cajon.txt")
		if os.WriteFile(ruta, []byte("\ufeff"+informe.String()), 0o644) == nil {
			fmt.Println("\nInforme guardado en:", ruta)
			return
		}
	}
	fmt.Println("\nNo se pudo guardar el informe: toma una foto de esta pantalla.")
}

func main() {
	di("PRUEBA DEL CAJON MONEDERO - Barminister")
	di("%s", time.Now().Format("2006-01-02 15:04"))
	di("Antes de empezar: cierra Chrome y Edge por completo.")
	for {
		imps, err := impresoras()
		if err != nil {
			di("No se pudieron listar las impresoras: %v", err)
		}
		coms := puertosCOM()
		lista := append(append([]destino{}, imps...), coms...)

		di("\nIMPRESORAS INSTALADAS EN WINDOWS")
		for i, d := range imps {
			extra := ""
			if d.offline {
				extra += "  [SIN CONEXION]"
			}
			if d.trabajos > 0 {
				extra += fmt.Sprintf("  [%d trabajos atascados o en cola]", d.trabajos)
			}
			di("  %d) %s  (puerto %s, driver %s)%s", i+1, d.nombre, d.puerto, d.driver, extra)
		}
		if len(imps) == 0 {
			di("  Ninguna")
		}
		di("\nPUERTOS COM (los unicos que Barminister puede usar desde Chrome)")
		for i, d := range coms {
			di("  %d) %s  (%s)", len(imps)+i+1, d.nombre, d.driver)
		}
		if len(coms) == 0 {
			di("  Ninguno: Chrome no tiene por donde hablarle a la impresora en este PC.")
		}

		if len(lista) > 0 {
			n, err := strconv.Atoi(pregunta("\nEscribe el numero de la impresora de tickets:"))
			if err != nil || n < 1 || n > len(lista) {
				di("Ese numero no esta en la lista.")
				continue
			}
			d := lista[n-1]
			di("Elegida: %s", d.nombre)
			papel := probarTirilla(&d)
			resultado(d, papel, probarCajon(d))
		}
		guardar()
		if !siNo("\nQuieres probar otra opcion de la lista?") {
			return
		}
	}
}
