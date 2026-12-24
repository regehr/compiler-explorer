// veir-interpret runs the function called main, which must take no arguments,
// and shows what it returns. It reports undefined behaviour if it finds any:
// try changing the value of %two to 0.
//
// VeIR only reads MLIR's generic syntax. To convert from the usual one, use
//   mlir-opt --mlir-print-op-generic --mlir-print-local-scope

"builtin.module"() ({
  "func.func"() <{function_type = () -> i32, sym_name = "main"}> ({
    %x = "arith.constant"() <{value = 84 : i32}> : () -> i32
    %two = "arith.constant"() <{value = 2 : i32}> : () -> i32
    %r = "arith.divsi"(%x, %two) : (i32, i32) -> i32
    "func.return"(%r) : (i32) -> ()
  }) : () -> ()
}) : () -> ()
