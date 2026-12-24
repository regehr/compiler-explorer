; alive-tv is a translation validation tool based
; on Alive2:
;   https://github.com/AliveToolkit/alive2
;
; You can use it in two ways:
; 1. As illustrated by the default text below, if
;    you provide an LLVM IR function called src
;    and one called tgt, alive-tv will try to prove
;    that tgt refines src.
; 2. Otherwise, alive-tv will run an optimization
;    pipeline similar to -O2 on your code, and then
;    try to show that the optimized function(s)
;    refine the original one(s).

define i32 @src(i32 %x) {
  %r = udiv i32 %x, 8192
  ret i32 %r
}

define i32 @tgt(i32 %x) {
  %r = lshr i32 %x, 13
  ret i32 %r
}

; main() is for llubi, alive-exec and veir-interpret
define i32 @main() {
  %x = freeze i32 poison
  %rs = udiv i32 %x, 8192
  %rt = lshr i32 %x, 13
  ret i32 1
}

; A good "getting started" exercise with Alive2
; would be to change the udiv (unsigned divide)
; instruction in @src above into an sdiv (signed
; divide) and then fix @tgt so that the optimization
; is again correct.

; other available tools:
; - llubi -- undefined-behavior-aware interpreter
; - alive-exec -- Alive-based UB-aware interpreter
; - veir-interpret -- VeIR interpreter (no function calls yet)
; - backend-tv -- experimental translation validation
;   for RV64 and AArch64 backends

; By default, backend-tv will invoke the appropriate
; LLVM backend, but you can alternatively provide
; your own assembly. To do this, open a Tree (IDE mode)
; pane, keep the IR in example.ll, and add one .s file
; next to it. Here's an example:
; https://alive2.llvm.org/ce/z/nq4odW

; HINT: If you are running into timeouts, please
; consider passing the --disable-undef-input flag
; to alive-tv. Avoiding the need to reason about
; undef tends to make Alive2 a lot faster.

; Hosting is provided by Google
; This instance is administered by John Regehr
; Alive2 is developed by Nuno P. Lopes and others
