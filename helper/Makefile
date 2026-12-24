GO ?= go

.PHONY: build build-all test vet smoke clean

## build: host-platform binary at ../bin/snmp-helper
build:
	mkdir -p ../bin
	CGO_ENABLED=0 $(GO) build -trimpath -ldflags "-s -w" -o ../bin/snmp-helper .

## build-all: every VS Code platform into ../bin/<platform>/
build-all:
	GO=$(GO) ./build.sh

test:
	$(GO) test ./...

vet:
	$(GO) vet ./...

## smoke: build linux-x64 and exercise it over stdio JSON-RPC
smoke:
	GO=$(GO) ./smoke.sh

clean:
	rm -rf ../bin
