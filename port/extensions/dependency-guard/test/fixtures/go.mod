module example.test/sample

go 1.22

require (
	github.com/spf13/cobra v1.8.0
	golang.org/x/sys v0.20.0 // indirect
	example.test/local v0.0.0
)

require github.com/go-chi/chi/v5 v5.0.12

replace example.test/local => ../local
