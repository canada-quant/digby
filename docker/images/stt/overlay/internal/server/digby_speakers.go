// SPDX-License-Identifier: Apache-2.0

// Digby overlay for the parakeet server (copied into internal/server by
// docker/images/stt/Dockerfile; wired in by patches/parakeet-speakers.patch):
// speaker diarization on diarize=true with Digby's embedding + clustering
// diarizer (internal/speakers), and GET /v1/audio/capabilities so a client can
// ask whether this server diarizes before sending audio.
//
// Requests without diarize=true never reach this file: the default path is
// byte-for-byte the upstream server's.

package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"parakeet/internal/asr"
	"parakeet/internal/audio"
	"parakeet/internal/ortutil"
	"parakeet/internal/speakers"
)

// Environment knobs (read once at startup).
const (
	envSpeakerDiarization = "PARAKEET_SPEAKER_DIARIZATION"  // "false" turns it off
	envSpeakerModel       = "PARAKEET_SPEAKER_MODEL"        // default <models>/speaker/embedding.onnx
	envSpeakerThreshold   = "PARAKEET_SPEAKER_THRESHOLD"    // cosine similarity, default 0.25
	envSpeakerMaxSpeakers = "PARAKEET_SPEAKER_MAX_SPEAKERS" // automatic ceiling, default 8
)

// SpeakerSegment is one speaker-attributed piece of the transcript.
type SpeakerSegment struct {
	Speaker string  `json:"speaker"`
	Start   float64 `json:"start"`
	End     float64 `json:"end"`
	Text    string  `json:"text"`
}

// SpeakerSpan is a stretch of speech by one speaker, straight from the
// diarizer (independent of what the ASR transcribed).
type SpeakerSpan struct {
	Speaker string  `json:"speaker"`
	Start   float64 `json:"start"`
	End     float64 `json:"end"`
}

// SpeakerTranscriptionResponse answers diarize=true. Speakers lists the labels
// in order of first appearance (S1 speaks first). Segments is the transcript
// by speaker; Turns is who spoke when, including speech the ASR produced no
// words for (talk time). No omitempty: silent audio still returns the keys.
type SpeakerTranscriptionResponse struct {
	Task     string           `json:"task"`
	Language string           `json:"language"`
	Duration float64          `json:"duration"`
	Text     string           `json:"text"`
	Speakers []string         `json:"speakers"`
	Segments []SpeakerSegment `json:"segments"`
	Turns    []SpeakerSpan    `json:"turns"`
}

// AudioCapabilities answers GET /v1/audio/capabilities.
type AudioCapabilities struct {
	Object      string                `json:"object"` // always "audio.capabilities"
	Diarization DiarizationCapability `json:"diarization"`
}

// DiarizationCapability says whether diarize=true works here, and how.
type DiarizationCapability struct {
	Enabled     bool     `json:"enabled"`
	Method      string   `json:"method,omitempty"`
	Model       string   `json:"model,omitempty"`
	MaxSpeakers int      `json:"max_speakers,omitempty"`
	Hints       []string `json:"hints,omitempty"`
}

// newDigbySpeakers loads the speaker diarizer when its model is present and it
// is not switched off. A missing model is not an error (diarization is simply
// unavailable and the capabilities answer says so); a broken one is, so it
// surfaces at startup.
func newDigbySpeakers(cfg Config) (*speakers.Diarizer, error) {
	if v := strings.ToLower(strings.TrimSpace(os.Getenv(envSpeakerDiarization))); v == "false" || v == "0" || v == "off" || v == "no" {
		slog.Info("speaker diarization disabled", "env", envSpeakerDiarization)
		return nil, nil
	}
	model := os.Getenv(envSpeakerModel)
	if model == "" {
		model = filepath.Join(cfg.ModelsDir, "speaker", "embedding.onnx")
	}
	if _, err := os.Stat(model); err != nil {
		slog.Info("speaker diarization unavailable: no speaker embedding model", "path", model)
		return nil, nil
	}
	sc := speakers.DefaultConfig()
	if v := os.Getenv(envSpeakerThreshold); v != "" {
		f, err := strconv.ParseFloat(v, 64)
		if err != nil || f <= 0 || f >= 1 {
			return nil, fmt.Errorf("%s must be a number between 0 and 1, got %q", envSpeakerThreshold, v)
		}
		sc.Threshold = f
	}
	if v := os.Getenv(envSpeakerMaxSpeakers); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > speakers.MaxSpeakersLimit {
			return nil, fmt.Errorf("%s must be between 1 and %d, got %q", envSpeakerMaxSpeakers, speakers.MaxSpeakersLimit, v)
		}
		sc.MaxSpeakers = n
	}
	vad := cfg.VADModelPath
	if vad == "" {
		vad = filepath.Join(cfg.ModelsDir, "vad", "silero_vad.onnx")
	}
	if _, err := ortutil.Init(); err != nil {
		return nil, err
	}
	d, err := speakers.New(model, vad, sc, cfg.Workers)
	if err != nil {
		return nil, fmt.Errorf("speaker diarization: %w", err)
	}
	slog.Info("speaker diarization enabled", "model", d.Model(), "threshold", sc.Threshold, "max_speakers", sc.MaxSpeakers)
	return d, nil
}

// handleAudioCapabilities answers GET /v1/audio/capabilities.
func (s *Server) handleAudioCapabilities(w http.ResponseWriter, r *http.Request) {
	setCORSHeaders(w)
	if r.Method == "OPTIONS" {
		w.WriteHeader(http.StatusOK)
		return
	}
	if r.Method != "GET" {
		sendError(w, "Method not allowed", "invalid_request_error", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(s.audioCapabilities())
}

func (s *Server) audioCapabilities() AudioCapabilities {
	caps := AudioCapabilities{Object: "audio.capabilities"}
	switch {
	case s.speakers != nil:
		caps.Diarization = DiarizationCapability{
			Enabled:     true,
			Method:      "embedding-clustering",
			Model:       s.speakers.Model(),
			MaxSpeakers: speakers.MaxSpeakersLimit,
			Hints:       []string{"num_speakers", "min_speakers", "max_speakers"},
		}
	case s.diarizer != nil:
		caps.Diarization = DiarizationCapability{Enabled: true, Method: diarizationID}
	}
	return caps
}

// wordTranscriber is what the diarized path needs from the ASR side
// (*asr.Transcriber; a fake in tests).
type wordTranscriber interface {
	TranscribeWordsSamples(ctx context.Context, samples []float32) ([]asr.Word, error)
}

// handleSpeakerTranscription serves diarize=true: transcribe with word timings
// and diarize the same samples concurrently, then give every word the speaker
// whose turns overlap it most. Always JSON (response_format and stream do not
// apply, as on the upstream diarized path).
func (s *Server) handleSpeakerTranscription(w http.ResponseWriter, r *http.Request, audioData []byte, language string) {
	s.serveSpeakerTranscription(w, r, audioData, language, s.transcriber)
}

func (s *Server) serveSpeakerTranscription(w http.ResponseWriter, r *http.Request, audioData []byte, language string, asrw wordTranscriber) {
	hints, err := parseSpeakerHints(r)
	if err != nil {
		sendError(w, err.Error(), "invalid_request_error", http.StatusBadRequest)
		return
	}
	samples, err := audio.Load(audioData, s.converter)
	if err != nil {
		if errors.Is(err, audio.ErrUnsupportedAudio) {
			sendError(w, "Unsupported or malformed audio: "+err.Error(), "invalid_request_error", http.StatusBadRequest)
			return
		}
		sendError(w, "Failed to load audio: "+err.Error(), "server_error", http.StatusInternalServerError)
		return
	}

	started := time.Now()
	var (
		words      []asr.Word
		turns      []speakers.Turn
		werr, derr error
		wg         sync.WaitGroup
	)
	wg.Add(2)
	go func() { defer wg.Done(); words, werr = asrw.TranscribeWordsSamples(r.Context(), samples) }()
	go func() { defer wg.Done(); turns, derr = s.speakers.Diarize(r.Context(), samples, hints) }()
	wg.Wait()
	if werr != nil {
		s.writeTranscribeError(w, werr)
		return
	}
	if derr != nil {
		sendError(w, "Diarization failed: "+derr.Error(), "server_error", http.StatusInternalServerError)
		return
	}

	resp := buildSpeakerResponse(language, float64(len(samples))/16000.0, words, turns)
	slog.Info("diarized",
		"speakers", len(resp.Speakers), "segments", len(resp.Segments),
		"audio_seconds", resp.Duration, "elapsed", time.Since(started).Round(time.Millisecond))
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(resp)
}

// parseSpeakerHints reads num_speakers / min_speakers / max_speakers (whole
// numbers, 1..MaxSpeakersLimit; num_speakers wins over the bounds).
func parseSpeakerHints(r *http.Request) (speakers.Options, error) {
	var opt speakers.Options
	for _, f := range []struct {
		name string
		dst  *int
	}{{"num_speakers", &opt.NumSpeakers}, {"min_speakers", &opt.MinSpeakers}, {"max_speakers", &opt.MaxSpeakers}} {
		v := strings.TrimSpace(r.FormValue(f.name))
		if v == "" {
			continue
		}
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			return opt, fmt.Errorf("%s must be a whole number between 1 and %d", f.name, speakers.MaxSpeakersLimit)
		}
		*f.dst = n
	}
	if opt.NumSpeakers > 0 {
		opt.MinSpeakers, opt.MaxSpeakers = 0, 0
	}
	return opt, opt.Validate()
}

// buildSpeakerResponse attributes the words and shapes the JSON answer.
func buildSpeakerResponse(language string, duration float64, words []asr.Word, turns []speakers.Turn) SpeakerTranscriptionResponse {
	in := make([]speakers.Word, len(words))
	for i, w := range words {
		in[i] = speakers.Word{Text: w.Text, Start: w.Start, End: w.End}
	}
	turns = speakers.NormalizeTurns(turns)
	segs := speakers.AssignWords(in, turns)
	out := SpeakerTranscriptionResponse{
		Task:     "transcribe",
		Language: language,
		Duration: duration,
		Speakers: []string{},
		Segments: make([]SpeakerSegment, 0, len(segs)),
		Turns:    make([]SpeakerSpan, 0, len(turns)),
	}
	count := speakers.NumTurnSpeakers(turns)
	texts := make([]string, 0, len(segs))
	for _, sg := range segs {
		if sg.Speaker+1 > count {
			count = sg.Speaker + 1 // words but no turns: everything is S1
		}
		out.Segments = append(out.Segments, SpeakerSegment{
			Speaker: speakers.Label(sg.Speaker),
			Start:   roundMillis(sg.Start),
			End:     roundMillis(clampTo(sg.End, duration)),
			Text:    sg.Text,
		})
		texts = append(texts, sg.Text)
	}
	for i := 0; i < count; i++ {
		out.Speakers = append(out.Speakers, speakers.Label(i))
	}
	for _, t := range turns {
		out.Turns = append(out.Turns, SpeakerSpan{
			Speaker: speakers.Label(t.Speaker),
			Start:   roundMillis(t.Start),
			End:     roundMillis(clampTo(t.End, duration)),
		})
	}
	out.Text = strings.Join(texts, " ")
	return out
}

func roundMillis(v float64) float64 { return math.Round(v*1000) / 1000 }

func clampTo(v, max float64) float64 {
	if max > 0 && v > max {
		return max
	}
	return v
}
