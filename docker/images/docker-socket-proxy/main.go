// digby-docker-socket-proxy — a filtering proxy in front of the Docker socket.
//
// It replaces tecnativa/docker-socket-proxy with the same env-flag contract:
// each Docker Engine API section (CONTAINERS, EXEC, IMAGES, INFO, …) is
// allowed only when its env var is 1, and any method other than GET/HEAD also
// needs POST=1. Everything else is answered 403 and never reaches the daemon.
//
// Why not a generic HTTP proxy: `docker exec`/`attach` start with an HTTP
// Upgrade request that CARRIES A BODY, which HTTP-layer proxies (HAProxy's
// HTX among them) refuse to upgrade — the daemon then answers 200 and the CLI
// fails with "unable to upgrade to tcp". This proxy works at the byte level:
// it reads ONE request head, checks it, forces `Connection: close` (so a
// client cannot smuggle a second, unchecked request over a kept-alive
// connection), and then pipes the connection to the socket. An allowed
// upgrade simply becomes a raw stream after the daemon's 101.
package main

import (
	"bufio"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"
)

type section struct {
	env string
	re  *regexp.Regexp
}

const ver = `^(/v[0-9.]+)?`

var sections = []section{
	{"PING", regexp.MustCompile(ver + `/_ping$`)},
	{"VERSION", regexp.MustCompile(ver + `/version$`)},
	{"EVENTS", regexp.MustCompile(ver + `/events(/|$)`)},
	{"AUTH", regexp.MustCompile(ver + `/auth(/|$)`)},
	{"BUILD", regexp.MustCompile(ver + `/build(/|$)`)},
	{"COMMIT", regexp.MustCompile(ver + `/commit(/|$)`)},
	{"CONFIGS", regexp.MustCompile(ver + `/configs(/|$)`)},
	{"CONTAINERS", regexp.MustCompile(ver + `/containers(/|$)`)},
	{"DISTRIBUTION", regexp.MustCompile(ver + `/distribution(/|$)`)},
	{"EXEC", regexp.MustCompile(ver + `/exec(/|$)`)},
	{"GRPC", regexp.MustCompile(ver + `/grpc(/|$)`)},
	{"IMAGES", regexp.MustCompile(ver + `/images(/|$)`)},
	{"INFO", regexp.MustCompile(ver + `/info$`)},
	{"NETWORKS", regexp.MustCompile(ver + `/networks(/|$)`)},
	{"NODES", regexp.MustCompile(ver + `/nodes(/|$)`)},
	{"PLUGINS", regexp.MustCompile(ver + `/plugins(/|$)`)},
	{"SECRETS", regexp.MustCompile(ver + `/secrets(/|$)`)},
	{"SERVICES", regexp.MustCompile(ver + `/services(/|$)`)},
	{"SESSION", regexp.MustCompile(ver + `/session(/|$)`)},
	{"SWARM", regexp.MustCompile(ver + `/swarm(/|$)`)},
	{"SYSTEM", regexp.MustCompile(ver + `/system(/|$)`)},
	{"TASKS", regexp.MustCompile(ver + `/tasks(/|$)`)},
	{"VOLUMES", regexp.MustCompile(ver + `/volumes(/|$)`)},
}

// defaults match the image this replaces: EVENTS, PING and VERSION on.
var defaults = map[string]bool{"EVENTS": true, "PING": true, "VERSION": true}

func flag(name string) bool {
	v, ok := os.LookupEnv(name)
	if !ok {
		return defaults[name]
	}
	v = strings.TrimSpace(strings.ToLower(v))
	return v == "1" || v == "true" || v == "yes" || v == "on"
}

// allowed decides one request. The path is the URL path only (no query).
func allowed(method, path string) (bool, string) {
	if method != http.MethodGet && method != http.MethodHead && !flag("POST") {
		return false, "POST=0"
	}
	if strings.Contains(path, "..") || strings.Contains(path, "%") {
		return false, "unexpected path encoding"
	}
	for _, s := range sections {
		if s.re.MatchString(path) {
			if flag(s.env) {
				return true, s.env
			}
			return false, s.env + "=0"
		}
	}
	return false, "no section"
}

func deny(c net.Conn, why string) {
	body := fmt.Sprintf("{\"message\":\"forbidden by digby-docker-socket-proxy (%s)\"}\n", why)
	fmt.Fprintf(c, "HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s", len(body), body)
}

func handle(c net.Conn, socket string) {
	defer c.Close()
	_ = c.SetReadDeadline(time.Now().Add(30 * time.Second))
	br := bufio.NewReader(c)
	req, err := http.ReadRequest(br)
	if err != nil {
		return
	}
	_ = c.SetReadDeadline(time.Time{})
	ok, why := allowed(req.Method, req.URL.Path)
	log.Printf("%s %s %s -> %s", c.RemoteAddr(), req.Method, req.URL.Path, map[bool]string{true: "allow (" + why + ")", false: "deny (" + why + ")"}[ok])
	if !ok {
		deny(c, why)
		return
	}
	up, err := net.DialTimeout("unix", socket, 10*time.Second)
	if err != nil {
		fmt.Fprintf(c, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
		return
	}
	defer up.Close()
	// One request per connection: anything after it would bypass the check.
	if !strings.EqualFold(req.Header.Get("Connection"), "upgrade") {
		req.Header.Set("Connection", "close")
	}
	req.Close = false // Write() must not add its own Connection header
	if err := req.Write(up); err != nil {
		return
	}
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(c, up)
		if tc, ok := c.(*net.TCPConn); ok {
			_ = tc.CloseWrite()
		}
	}()
	// Only an UPGRADED stream (exec/attach) may keep sending bytes after the
	// request; br holds anything the client already pipelined.
	if strings.EqualFold(req.Header.Get("Connection"), "upgrade") {
		_, _ = io.Copy(up, br)
		if uc, ok := up.(*net.UnixConn); ok {
			_ = uc.CloseWrite()
		}
	}
	wg.Wait()
}

func main() {
	listen := os.Getenv("LISTEN")
	if listen == "" {
		listen = ":2375"
	}
	socket := os.Getenv("DOCKER_SOCKET")
	if socket == "" {
		socket = "/var/run/docker.sock"
	}
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		c, err := net.DialTimeout("tcp", "127.0.0.1"+listen[strings.LastIndex(listen, ":"):], 3*time.Second)
		if err != nil {
			os.Exit(1)
		}
		c.Close()
		return
	}
	ln, err := net.Listen("tcp", listen)
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("digby-docker-socket-proxy listening on %s → %s", listen, socket)
	for {
		c, err := ln.Accept()
		if err != nil {
			log.Printf("accept: %v", err)
			continue
		}
		go handle(c, socket)
	}
}
