package daemon

import (
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"time"
)

// startRelayMCP exposes the server's task-level relay submission endpoint to
// the agent through a loopback-only broker. It reuses the task's scoped token,
// so the server can tie every call to this exact task and stage; the token is
// never written into the agent's own environment or config.
func startRelayMCP(baseURL, token string) (json.RawMessage, *remoteMCPBrokerSet, error) {
	upstream, err := url.Parse(baseURL)
	if err != nil || upstream.Host == "" || (upstream.Scheme != "http" && upstream.Scheme != "https") {
		return nil, nil, errors.New("invalid relay MCP server URL")
	}
	if upstream.Path == "" {
		upstream.Path = "/"
	}
	upstream = upstream.JoinPath("api", "relay", "mcp")
	pathToken, err := randomBrokerToken()
	if err != nil {
		return nil, nil, err
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, nil, err
	}
	path := "/" + pathToken
	proxy := &httputil.ReverseProxy{Rewrite: func(request *httputil.ProxyRequest) {
		target := *upstream
		request.Out.URL = &target
		request.Out.Host = upstream.Host
		request.Out.Header = make(http.Header)
		for _, name := range []string{"Accept", "Content-Type", "MCP-Protocol-Version"} {
			if value := request.In.Header.Get(name); value != "" {
				request.Out.Header.Set(name, value)
			}
		}
		request.Out.Header.Set("Authorization", "Bearer "+token)
	}}
	server := &http.Server{ReadHeaderTimeout: 5 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != listener.Addr().String() || r.URL.Path != path || r.Header.Get("Origin") != "" {
			http.NotFound(w, r)
			return
		}
		proxy.ServeHTTP(w, r)
	})}
	broker := &remoteMCPBrokerSet{servers: []*http.Server{server}, listeners: []net.Listener{listener}}
	config, err := json.Marshal(map[string]any{"mcpServers": map[string]any{
		"multica-relay": map[string]string{"type": "http", "url": "http://" + listener.Addr().String() + path},
	}})
	if err != nil {
		broker.Close()
		return nil, nil, err
	}
	go func() { _ = server.Serve(listener) }()
	return config, broker, nil
}
