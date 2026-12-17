;; hello - say hello (a WebAssembly program written by hand)
;; This file is written in "WebAssembly text format".
;; usage: hello [NAME]
;;
;; It is compiled to the binary file /bin/hello. The binary starts with the
;; bytes 00 61 73 6d ("\0asm"): that is how the system knows it is WebAssembly.
;;
;; A WebAssembly program cannot do anything by itself: to print text it calls
;; functions given by the system. Here we use WASI, a standard list of such
;; "system calls" (fd_write writes bytes to a file descriptor; 1 = the screen).
(module
  (import "wasi_snapshot_preview1" "fd_write"
    (func $fd_write (param $fd i32) (param $iovs i32) (param $count i32) (param $written i32) (result i32)))
  (import "wasi_snapshot_preview1" "args_sizes_get"
    (func $args_sizes_get (param $argc i32) (param $size i32) (result i32)))
  (import "wasi_snapshot_preview1" "args_get"
    (func $args_get (param $argv i32) (param $buf i32) (result i32)))

  ;; The memory of the program: one page of 64 KiB.
  ;;    0 .. 7     where to put the text to write (address, length)
  ;;    8 .. 15    number of arguments, size of the arguments
  ;;   16 .. 19    number of bytes written
  ;;   64 ..       our texts
  ;; 1024 ..       the table of arguments (addresses)
  ;; 4096 ..       the arguments themselves
  (memory (export "memory") 1)
  (data (i32.const 64) "Hello, ")
  (data (i32.const 80) "world")
  (data (i32.const 96) "! (from WebAssembly)\n")

  ;; print(address, length): write some bytes of memory to the screen
  (func $print (param $ptr i32) (param $len i32)
    (i32.store (i32.const 0) (local.get $ptr))
    (i32.store (i32.const 4) (local.get $len))
    (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 16))))

  ;; strlen(address): length of a text that ends with a 0 byte
  (func $strlen (param $p i32) (result i32)
    (local $n i32)
    (block $done
      (loop $next
        (br_if $done (i32.eqz (i32.load8_u (i32.add (local.get $p) (local.get $n)))))
        (local.set $n (i32.add (local.get $n) (i32.const 1)))
        (br $next)))
    (local.get $n))

  ;; The program starts here.
  (func (export "_start")
    (local $name i32)
    (drop (call $args_sizes_get (i32.const 8) (i32.const 12)))
    (drop (call $args_get (i32.const 1024) (i32.const 4096)))
    (call $print (i32.const 64) (i32.const 7))                ;; "Hello, "
    (if (i32.gt_u (i32.load (i32.const 8)) (i32.const 1))     ;; more than 1 argument?
      (then
        (local.set $name (i32.load (i32.const 1028)))         ;; address of argument 1
        (call $print (local.get $name) (call $strlen (local.get $name))))
      (else
        (call $print (i32.const 80) (i32.const 5))))          ;; "world"
    (call $print (i32.const 96) (i32.const 21)))              ;; "! (from WebAssembly)\n"
)
