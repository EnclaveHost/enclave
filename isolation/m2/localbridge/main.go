// The route broker of a LOCAL-RUN guest (`enclave run --forward`). A per-app guest has no network card; this root
// process gives the app a short, MEASURED list of TCP destinations: each line of /rt/local-routes,
// "name ip port vsockPort", becomes a listener on that loopback ip:port, spliced byte for byte to the host's vsock
// port. Init writes "ip name" into /etc/hosts, so the app reaches a route by its name. What crosses is whatever the
// app sends: TLS to a public service stays end to end (the host forwards ciphertext), plain HTTP to a tool on the
// developer's own machine is readable by that machine, which is where it is going.
//
// The list is part of the image, so the launch measurement says exactly which names this guest can reach; the host
// decides only whether a route works, never where it leads... except that the HOST END of each route is the host's:
// it could connect a route to something else. For TLS routes the app's certificate check catches that; a plain
// route has no such check and is for the developer's own machine only.
package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"time"

	"enclave.host/isolation/m2/vsock"
)

type route struct {
	name, ip   string
	port, vsoc uint32
}

func main() {
	f, err := os.Open("/rt/local-routes")
	if err != nil {
		fmt.Fprintln(os.Stderr, "local routes: none in this image")
		os.Exit(1)
	}
	var routes []route
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		p := strings.Fields(sc.Text())
		if len(p) != 4 {
			continue
		}
		port, e1 := strconv.ParseUint(p[2], 10, 16)
		vs, e2 := strconv.ParseUint(p[3], 10, 32)
		ip := net.ParseIP(p[1])
		if e1 != nil || e2 != nil || ip == nil || !ip.IsLoopback() || vs < 1024 || vs == 9501 || vs == 9502 {
			fmt.Fprintln(os.Stderr, "local routes: malformed line")
			os.Exit(1)
		}
		routes = append(routes, route{p[0], p[1], uint32(port), uint32(vs)})
	}
	f.Close()
	if len(routes) == 0 || len(routes) > 32 {
		fmt.Fprintln(os.Stderr, "local routes: 1-32 routes")
		os.Exit(1)
	}
	for _, r := range routes {
		ln, err := net.Listen("tcp", net.JoinHostPort(r.ip, strconv.Itoa(int(r.port))))
		if err != nil {
			fmt.Fprintf(os.Stderr, "local routes: %s: %v\n", r.name, err)
			os.Exit(1)
		}
		go serve(ln, r)
	}
	fmt.Printf("local routes ready: %d\n", len(routes))
	select {}
}

func serve(ln net.Listener, r route) {
	for {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		go func() {
			defer c.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			up, err := vsock.DialContext(ctx, vsock.CIDHost, r.vsoc)
			cancel()
			if err != nil {
				return
			}
			defer up.Close()
			done := make(chan struct{}, 2)
			go func() { io.Copy(up, c); done <- struct{}{} }()
			go func() { io.Copy(c, up); done <- struct{}{} }()
			<-done
		}()
	}
}
