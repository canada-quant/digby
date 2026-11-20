// SPDX-License-Identifier: Apache-2.0

package speakers

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	ort "github.com/yalue/onnxruntime_go"
)

// The ONNX-backed parts. The caller initialises the ONNX Runtime environment
// first (inside parakeet: ortutil.Init, shared with the ASR sessions).

// ── Silero VAD ───────────────────────────────────────────────────────────────

// Silero VAD v5+/v6 contract at 16 kHz (the same pinned silero_vad.onnx the
// server's chunker loads): 512-sample windows with 64 samples of left context,
// recurrent state [2,1,128] carried between calls.
const (
	sileroWindow  = 512
	sileroContext = 64
	sileroState   = 2 * 128
)

type sileroVAD struct {
	mu   sync.Mutex // one stateful run at a time; each call is one 32 ms window
	sess *ort.DynamicAdvancedSession
}

func newSileroVAD(path string) (*sileroVAD, error) {
	sess, err := ort.NewDynamicAdvancedSession(path,
		[]string{"input", "state", "sr"}, []string{"output", "stateN"}, nil)
	if err != nil {
		return nil, fmt.Errorf("load Silero VAD %s: %w", path, err)
	}
	return &sileroVAD{sess: sess}, nil
}

func (v *sileroVAD) FrameSeconds() float64 { return float64(sileroWindow) / sampleRate }

// Probabilities returns one speech probability per full 512-sample window.
func (v *sileroVAD) Probabilities(samples []float32) ([]float32, error) {
	n := len(samples) / sileroWindow
	probs := make([]float32, 0, n)
	state := make([]float32, sileroState)
	input := make([]float32, sileroContext+sileroWindow)
	sr, err := ort.NewTensor(ort.NewShape(1), []int64{sampleRate})
	if err != nil {
		return nil, err
	}
	defer sr.Destroy()
	v.mu.Lock()
	defer v.mu.Unlock()
	for i := 0; i < n; i++ {
		win := samples[i*sileroWindow : (i+1)*sileroWindow]
		copy(input[sileroContext:], win)
		in, err := ort.NewTensor(ort.NewShape(1, int64(len(input))), input)
		if err != nil {
			return nil, err
		}
		st, err := ort.NewTensor(ort.NewShape(2, 1, 128), state)
		if err != nil {
			in.Destroy()
			return nil, err
		}
		out, _ := ort.NewEmptyTensor[float32](ort.NewShape(1, 1))
		stOut, _ := ort.NewEmptyTensor[float32](ort.NewShape(2, 1, 128))
		runErr := v.sess.Run([]ort.Value{in, st, sr}, []ort.Value{out, stOut})
		if runErr == nil {
			probs = append(probs, out.GetData()[0])
			copy(state, stOut.GetData())
		}
		in.Destroy()
		st.Destroy()
		out.Destroy()
		stOut.Destroy()
		if runErr != nil {
			return nil, fmt.Errorf("Silero VAD run: %w", runErr)
		}
		// The trailing samples of this window are the next window's context.
		copy(input[:sileroContext], win[sileroWindow-sileroContext:])
	}
	return probs, nil
}

func (v *sileroVAD) Close() {
	if v.sess != nil {
		v.sess.Destroy()
		v.sess = nil
	}
}

// energyVAD stands in when the Silero model is missing.
type energyVAD struct{}

func (energyVAD) FrameSeconds() float64 { return float64(sileroWindow) / sampleRate }
func (energyVAD) Probabilities(s []float32) ([]float32, error) {
	return energyProbabilities(s, sileroWindow), nil
}
func (energyVAD) Close() {}

// ── Speaker embedding model ──────────────────────────────────────────────────

// onnxEmbedder runs a sherpa-onnx style speaker embedding model: input
// [batch, frames, 80] Kaldi fbank (mean-normalised), output [batch, dim].
// The model's own metadata says whether it wants [-1, 1] or int16-range
// samples (normalize_samples), so a WeSpeaker model swapped in at build time
// works unchanged.
type onnxEmbedder struct {
	sess  *ort.DynamicAdvancedSession
	dim   int
	scale float32
	name  string
}

func newONNXEmbedder(path string) (*onnxEmbedder, error) {
	inputs, outputs, err := ort.GetInputOutputInfo(path)
	if err != nil {
		return nil, fmt.Errorf("read speaker model %s: %w", path, err)
	}
	if len(inputs) != 1 || len(outputs) < 1 {
		return nil, fmt.Errorf("speaker model %s: want 1 input and 1 output, got %d and %d", path, len(inputs), len(outputs))
	}
	in, out := inputs[0], outputs[0]
	if len(in.Dimensions) != 3 || in.Dimensions[2] != numMelBins {
		return nil, fmt.Errorf("speaker model %s: input %q has shape %v, want [N, T, %d]", path, in.Name, in.Dimensions, numMelBins)
	}
	e := &onnxEmbedder{scale: 1, name: strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))}
	if len(out.Dimensions) == 2 && out.Dimensions[1] > 0 {
		e.dim = int(out.Dimensions[1])
	}
	if meta, err := ort.GetModelMetadata(path); err == nil {
		if v, ok, _ := meta.LookupCustomMetadataMap("normalize_samples"); ok && strings.TrimSpace(v) == "0" {
			e.scale = 32768
		}
		if e.dim == 0 {
			if v, ok, _ := meta.LookupCustomMetadataMap("output_dim"); ok {
				fmt.Sscanf(v, "%d", &e.dim)
			}
		}
		if v, ok, _ := meta.LookupCustomMetadataMap("comment"); ok {
			if src := strings.TrimSpace(strings.TrimPrefix(v, "This model is from ")); src != "" && src != v {
				e.name = src
			}
		}
		meta.Destroy()
	}
	if e.dim <= 0 {
		return nil, fmt.Errorf("speaker model %s: cannot tell the embedding size from output %q %v", path, out.Name, out.Dimensions)
	}
	e.sess, err = ort.NewDynamicAdvancedSession(path, []string{in.Name}, []string{out.Name}, nil)
	if err != nil {
		return nil, fmt.Errorf("load speaker model %s: %w", path, err)
	}
	return e, nil
}

// Embed returns one embedding per window. All windows in one call must have
// the same length (the diarizer batches them that way).
func (e *onnxEmbedder) Embed(windows [][]float32) ([][]float32, error) {
	if len(windows) == 0 {
		return nil, nil
	}
	frames := NumFrames(len(windows[0]))
	if frames == 0 {
		return nil, fmt.Errorf("window of %d samples is too short to embed", len(windows[0]))
	}
	data := make([]float32, 0, len(windows)*frames*numMelBins)
	for _, w := range windows {
		if NumFrames(len(w)) != frames {
			return nil, fmt.Errorf("windows in one batch must share a length")
		}
		feats := Fbank(w, e.scale)
		SubtractMean(feats)
		for _, row := range feats {
			data = append(data, row...)
		}
	}
	in, err := ort.NewTensor(ort.NewShape(int64(len(windows)), int64(frames), numMelBins), data)
	if err != nil {
		return nil, err
	}
	defer in.Destroy()
	out, err := ort.NewEmptyTensor[float32](ort.NewShape(int64(len(windows)), int64(e.dim)))
	if err != nil {
		return nil, err
	}
	defer out.Destroy()
	if err := e.sess.Run([]ort.Value{in}, []ort.Value{out}); err != nil {
		return nil, fmt.Errorf("speaker model run: %w", err)
	}
	flat := out.GetData()
	res := make([][]float32, len(windows))
	for i := range res {
		res[i] = append([]float32(nil), flat[i*e.dim:(i+1)*e.dim]...)
	}
	return res, nil
}

func (e *onnxEmbedder) Name() string { return e.name }

func (e *onnxEmbedder) Close() {
	if e.sess != nil {
		e.sess.Destroy()
		e.sess = nil
	}
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}
