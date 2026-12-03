package gudo

import (
	"fmt"
	"io"
	"os"
	"runtime"
	"strings"
)

// Error is an authoring mistake found while building the document, with the
// position in the .gudo.go file that made it when one is known.
type Error struct {
	// Pos is "file:line" of the offending call, or empty.
	Pos string
	// Msg is the message, without the position.
	Msg string
}

func (e *Error) Error() string {
	if e.Pos == "" {
		return e.Msg
	}
	return e.Pos + ": " + e.Msg
}

// failAt panics with an *Error. skip counts the frames above the function
// that calls failAt: 1 is that function's caller. A negative skip records no
// position.
func failAt(skip int, format string, args ...any) {
	e := &Error{Msg: fmt.Sprintf(format, args...)}
	if skip >= 0 {
		if _, file, line, ok := runtime.Caller(skip + 1); ok {
			e.Pos = fmt.Sprintf("%s:%d", file, line)
		}
	}
	panic(e)
}

// Run evaluates one definition function and prints the document as JSON on
// stdout, or the error on stderr with exit status 1. The udo CLI generates a
// tiny main package that calls it:
//
//	func main() { gudo.Run("Product", udo.Product) }
func Run(name string, define func(*Resource)) {
	os.Exit(run(name, define, os.Stdout, os.Stderr))
}

func run(name string, define func(*Resource), stdout, stderr io.Writer) (code int) {
	defer func() {
		if p := recover(); p != nil {
			if e, ok := p.(*Error); ok {
				fmt.Fprintln(stderr, e.Error())
			} else {
				fmt.Fprintf(stderr, "panic: %v\n", p)
				for _, frame := range userFrames() {
					fmt.Fprintln(stderr, "    at "+frame)
				}
			}
			code = 1
		}
	}()
	r := New(name)
	define(r)
	out, err := r.JSON()
	if err != nil {
		fmt.Fprintln(stderr, err.Error())
		return 1
	}
	if _, err := stdout.Write(out); err != nil {
		fmt.Fprintln(stderr, err.Error())
		return 1
	}
	return 0
}

// userFrames lists the .gudo.go positions on the panicking stack, so a
// runtime panic in a definition points at the user's own line.
func userFrames() []string {
	pcs := make([]uintptr, 64)
	n := runtime.Callers(3, pcs)
	frames := runtime.CallersFrames(pcs[:n])
	var out []string
	for {
		f, more := frames.Next()
		if strings.HasSuffix(f.File, ".gudo.go") {
			out = append(out, fmt.Sprintf("%s:%d", f.File, f.Line))
		}
		if !more {
			return out
		}
	}
}
