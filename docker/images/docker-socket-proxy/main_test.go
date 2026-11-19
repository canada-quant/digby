package main

import (
	"os"
	"testing"
)

func setenv(t *testing.T, kv map[string]string) {
	for _, k := range []string{"POST", "CONTAINERS", "EXEC", "IMAGES", "INFO", "NETWORKS", "VOLUMES", "PING", "VERSION", "EVENTS"} {
		os.Unsetenv(k)
	}
	for k, v := range kv {
		t.Setenv(k, v)
	}
}

func TestAllowed(t *testing.T) {
	setenv(t, map[string]string{"CONTAINERS": "1", "EXEC": "1", "IMAGES": "1", "INFO": "1", "POST": "1", "NETWORKS": "0"})
	cases := []struct {
		m, p string
		want bool
	}{
		{"GET", "/v1.47/containers/json", true},
		{"POST", "/v1.47/containers/create", true},
		{"POST", "/v1.47/exec/abc/start", true},
		{"POST", "/images/create", true},
		{"GET", "/v1.47/info", true},
		{"GET", "/_ping", true},
		{"HEAD", "/_ping", true},
		{"GET", "/v1.47/version", true},
		{"GET", "/v1.47/networks", false},
		{"GET", "/v1.47/volumes", false},
		{"GET", "/v1.47/system/df", false},
		{"POST", "/v1.47/swarm/init", false},
		{"GET", "/v1.47/containersx", false},
		{"GET", "/v1.47/containers/../networks", false},
		{"GET", "/v1.47/containers%2F..%2Fnetworks", false},
		{"GET", "/", false},
	}
	for _, c := range cases {
		if got, why := allowed(c.m, c.p); got != c.want {
			t.Errorf("%s %s = %v (%s), want %v", c.m, c.p, got, why, c.want)
		}
	}
}

func TestPostGate(t *testing.T) {
	setenv(t, map[string]string{"CONTAINERS": "1"})
	if ok, _ := allowed("GET", "/containers/json"); !ok {
		t.Fatal("GET should pass with POST unset")
	}
	if ok, _ := allowed("POST", "/containers/create"); ok {
		t.Fatal("POST must need POST=1")
	}
	if ok, _ := allowed("DELETE", "/containers/x"); ok {
		t.Fatal("DELETE must need POST=1")
	}
}

func TestDefaults(t *testing.T) {
	setenv(t, nil)
	for _, p := range []string{"/_ping", "/version", "/events"} {
		if ok, _ := allowed("GET", p); !ok {
			t.Errorf("%s should be on by default", p)
		}
	}
	if ok, _ := allowed("GET", "/containers/json"); ok {
		t.Error("containers must be off by default")
	}
}
