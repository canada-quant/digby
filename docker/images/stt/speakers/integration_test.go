// SPDX-License-Identifier: Apache-2.0

package speakers

import (
	"context"
	"encoding/binary"
	"math"
	"os"
	"testing"
	"time"

	ort "github.com/yalue/onnxruntime_go"
)

// TestRealModelsTwoVoices runs the whole pipeline with the real ONNX models
// on a real two-voice recording. It needs the ONNX Runtime library and the
// models, so it is skipped unless all four are given:
//
//	DIGBY_SPEAKERS_ORT_LIB  path to libonnxruntime.so (>= 1.25)
//	DIGBY_SPEAKERS_MODEL    the speaker embedding model (the image's /models/speaker/embedding.onnx)
//	DIGBY_SPEAKERS_VAD      silero_vad.onnx (v6.2.1)
//	DIGBY_SPEAKERS_CLIP     16 kHz mono 16-bit WAV with voices A,B,A,B switching at
//	                        15, 30 and 45 s (parakeet's testdata/diarization/2-speakers.wav)
func TestRealModelsTwoVoices(t *testing.T) {
	lib, model, vad, clip := os.Getenv("DIGBY_SPEAKERS_ORT_LIB"), os.Getenv("DIGBY_SPEAKERS_MODEL"),
		os.Getenv("DIGBY_SPEAKERS_VAD"), os.Getenv("DIGBY_SPEAKERS_CLIP")
	if lib == "" || model == "" || vad == "" || clip == "" {
		t.Skip("set DIGBY_SPEAKERS_ORT_LIB, _MODEL, _VAD and _CLIP to run against the real models")
	}
	ort.SetSharedLibraryPath(lib)
	if !ort.IsInitialized() {
		if err := ort.InitializeEnvironment(); err != nil {
			t.Fatal(err)
		}
		defer ort.DestroyEnvironment()
	}
	samples := readPCM16Mono(t, clip)
	d, err := New(model, vad, DefaultConfig(), 1)
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	start := time.Now()
	turns, err := d.Diarize(context.Background(), samples, Options{})
	if err != nil {
		t.Fatal(err)
	}
	elapsed := time.Since(start)
	audioSec := float64(len(samples)) / sampleRate
	t.Logf("model %s: %.1f s of audio diarized in %s (%.3f x real time)", d.Model(), audioSec, elapsed.Round(time.Millisecond), elapsed.Seconds()/audioSec)
	for _, tr := range turns {
		t.Logf("  %s %6.2f–%6.2f", Label(tr.Speaker), tr.Start, tr.End)
	}

	// Speaker per second of audio at the four turn midpoints and boundaries.
	at := func(sec float64) int { return SpeakerAt(sec, sec+0.01, turns) }
	if a, b := at(7), at(22); a == b {
		t.Fatalf("voices A (7 s) and B (22 s) got the same speaker %d", a)
	}
	if at(7) != at(37) || at(22) != at(52) {
		t.Fatalf("a voice changed label across the file: A %d/%d, B %d/%d", at(7), at(37), at(22), at(52))
	}
	seen := map[int]bool{}
	for _, tr := range turns {
		seen[tr.Speaker] = true
	}
	if len(seen) != 2 {
		t.Fatalf("found %d speakers, want 2", len(seen))
	}
	for _, boundary := range []float64{15, 30, 45} {
		if at(boundary-1.2) == at(boundary+1.2) {
			t.Errorf("no speaker change around %.0f s", boundary)
		}
	}

	// The hint is honoured even when it is wrong.
	turns3, err := d.Diarize(context.Background(), samples, Options{NumSpeakers: 3})
	if err != nil {
		t.Fatal(err)
	}
	seen = map[int]bool{}
	for _, tr := range turns3 {
		seen[tr.Speaker] = true
	}
	if len(seen) != 3 {
		t.Fatalf("num_speakers=3 gave %d speakers", len(seen))
	}
}

func readPCM16Mono(t *testing.T, path string) []float32 {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(b) < 44 || string(b[0:4]) != "RIFF" || string(b[8:12]) != "WAVE" {
		t.Fatalf("%s is not a WAV file", path)
	}
	off := 12
	for off+8 <= len(b) {
		id, size := string(b[off:off+4]), int(binary.LittleEndian.Uint32(b[off+4:off+8]))
		body := off + 8
		switch id {
		case "fmt ":
			ch, rate, bits := binary.LittleEndian.Uint16(b[body+2:]), binary.LittleEndian.Uint32(b[body+4:]), binary.LittleEndian.Uint16(b[body+14:])
			if ch != 1 || rate != sampleRate || bits != 16 {
				t.Fatalf("%s: want 16 kHz mono 16-bit, got %d ch %d Hz %d bit", path, ch, rate, bits)
			}
		case "data":
			end := int(math.Min(float64(body+size), float64(len(b))))
			out := make([]float32, (end-body)/2)
			for i := range out {
				out[i] = float32(int16(binary.LittleEndian.Uint16(b[body+2*i:]))) / 32768
			}
			return out
		}
		off = body + size + size%2
	}
	t.Fatalf("%s has no data chunk", path)
	return nil
}
