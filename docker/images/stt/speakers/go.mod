// Standalone module so `go test ./...` runs here without the parakeet tree.
// The Dockerfile copies only the *.go files into parakeet/internal/speakers,
// where they build against parakeet's own go.mod (same onnxruntime_go pin).
module digby/stt/speakers

go 1.24

require github.com/yalue/onnxruntime_go v1.30.1
