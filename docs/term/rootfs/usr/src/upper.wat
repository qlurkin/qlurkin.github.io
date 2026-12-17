;; upper - convert text to UPPER CASE (a WebAssembly program)
;; usage: upper            then type lines of text, Ctrl+D to finish
;;        echo hello | upper
;;
;; It reads its standard input (file descriptor 0) with the WASI call fd_read,
;; changes the letters a-z into A-Z, and writes the result to its standard
;; output (file descriptor 1) with fd_write.
(module
  (import "wasi_snapshot_preview1" "fd_read"
    (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write"
    (func $fd_write (param i32 i32 i32 i32) (result i32)))

  ;; memory:  0..7 read buffer descriptor   8 bytes read
  ;;         16..23 write buffer descriptor 24 bytes written   1024.. the text
  (memory (export "memory") 1)

  (func (export "_start")
    (local $n i32) (local $i i32) (local $c i32)
    (block $end
      (loop $read
        ;; read up to 4096 bytes into address 1024
        (i32.store (i32.const 0) (i32.const 1024))
        (i32.store (i32.const 4) (i32.const 4096))
        (br_if $end (call $fd_read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 8)))
        (local.set $n (i32.load (i32.const 8)))
        (br_if $end (i32.eqz (local.get $n)))                ;; 0 bytes: end of input
        ;; for i in 0 .. n-1: if 'a' <= c <= 'z' then c = c - 32
        (local.set $i (i32.const 0))
        (block $done
          (loop $each
            (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
            (local.set $c (i32.load8_u (i32.add (i32.const 1024) (local.get $i))))
            (if (i32.and (i32.ge_u (local.get $c) (i32.const 97))
                         (i32.le_u (local.get $c) (i32.const 122)))
              (then (i32.store8 (i32.add (i32.const 1024) (local.get $i))
                                (i32.sub (local.get $c) (i32.const 32)))))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $each)))
        ;; write the n bytes
        (i32.store (i32.const 16) (i32.const 1024))
        (i32.store (i32.const 20) (local.get $n))
        (drop (call $fd_write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 24)))
        (br $read))))
)
