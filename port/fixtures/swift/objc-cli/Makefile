# Builds build/objc-cli with debug info and writes build/compile_commands.json (paths are absolute only in the
# generated file, which is ignored). `make` -> binary, `make compile_commands.json` -> the database.
CC := clang
CFLAGS := -g -O0 -fobjc-arc -Wall
SRC := src/main.m src/Shape.m src/Summary.mm
ROOT := $(CURDIR)

all: build/objc-cli compile_commands.json

build/objc-cli: $(SRC) $(wildcard src/*.h)
	mkdir -p build
	$(CC) $(CFLAGS) -c src/Shape.m -o build/Shape.o
	$(CC) $(CFLAGS) -c src/main.m -o build/main.o
	$(CC) $(CFLAGS) -std=c++17 -c src/Summary.mm -o build/Summary.o
	$(CC) -g build/main.o build/Shape.o build/Summary.o -framework Foundation -lc++ -o $@
	dsymutil $@

compile_commands.json: Makefile
	printf '[\n' > $@
	printf '  {"directory": "%s", "file": "src/main.m", "arguments": ["clang", "-g", "-O0", "-fobjc-arc", "-c", "src/main.m"]},\n' "$(ROOT)" >> $@
	printf '  {"directory": "%s", "file": "src/Shape.m", "arguments": ["clang", "-g", "-O0", "-fobjc-arc", "-c", "src/Shape.m"]},\n' "$(ROOT)" >> $@
	printf '  {"directory": "%s", "file": "src/Summary.mm", "arguments": ["clang", "-g", "-O0", "-fobjc-arc", "-std=c++17", "-c", "src/Summary.mm"]}\n' "$(ROOT)" >> $@
	printf ']\n' >> $@

clean:
	rm -rf build compile_commands.json

.PHONY: all clean
