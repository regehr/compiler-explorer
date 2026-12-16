; Select CIRE_LLVM in the compiler picker.
; Enter --function=square --default-domain=[1,2] in the compiler options.
; Open the compiler's Output pane to read the error analysis report.

define double @square(double %x) {
  %product = fmul double %x, %x
  ret double %product
}
