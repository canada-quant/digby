// SPDX-License-Identifier: Apache-2.0

package server

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"parakeet/internal/asr"
	"parakeet/internal/speakers"
)

// Fakes: a "voice" is a constant sample level (0.1 = A, 0.2 = B); the fake
// VAD calls any non-silent frame speech and the fake embedder maps a level to
// a fixed direction, so the handler is exercised without models.

type levelVAD struct{}

func (levelVAD) FrameSeconds() float64 { return 512.0 / 16000 }
func (levelVAD) Close()                {}
func (levelVAD) Probabilities(s []float32) ([]float32, error) {
	p := make([]float32, len(s)/512)
	for i := range p {
		if s[i*512+256] != 0 {
			p[i] = 1
		}
	}
	return p, nil
}

type levelEmbedder struct{}

func (levelEmbedder) Close() {}
func (levelEmbedder) Embed(ws [][]float32) ([][]float32, error) {
	out := make([][]float32, len(ws))
	for i, w := range ws {
		v := make([]float32, 4)
		if w[len(w)/2] > 0.15 {
			v[1] = 1
		} else {
			v[0] = 1
		}
		out[i] = v
	}
	return out, nil
}

type fakeWords struct {
	words []asr.Word
	err   error
}

func (f fakeWords) TranscribeWordsSamples(context.Context, []float32) ([]asr.Word, error) {
	return f.words, f.err
}

// wav encodes (level, seconds) parts as a 16 kHz mono 16-bit WAV.
func wav(parts ...[2]float64) []byte {
	var pcm []int16
	for _, p := range parts {
		for i := 0; i < int(p[1]*16000); i++ {
			pcm = append(pcm, int16(p[0]*32767))
		}
	}
	var b bytes.Buffer
	data := len(pcm) * 2
	b.WriteString("RIFF")
	binary.Write(&b, binary.LittleEndian, uint32(36+data))
	b.WriteString("WAVEfmt ")
	for _, v := range []any{uint32(16), uint16(1), uint16(1), uint32(16000), uint32(32000), uint16(2), uint16(16)} {
		binary.Write(&b, binary.LittleEndian, v)
	}
	b.WriteString("data")
	binary.Write(&b, binary.LittleEndian, uint32(data))
	binary.Write(&b, binary.LittleEndian, pcm)
	return b.Bytes()
}

func formRequest(t *testing.T, fields map[string]string) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	for k, v := range fields {
		mw.WriteField(k, v)
	}
	mw.Close()
	r := httptest.NewRequest("POST", "/v1/audio/transcriptions", &body)
	r.Header.Set("Content-Type", mw.FormDataContentType())
	if err := r.ParseMultipartForm(1 << 20); err != nil {
		t.Fatal(err)
	}
	return r
}

func speakerServer() *Server {
	return &Server{speakers: speakers.NewWith(levelVAD{}, levelEmbedder{}, speakers.DefaultConfig(), 1)}
}

func TestSpeakerTranscriptionLabelsSegments(t *testing.T) {
	s := speakerServer()
	audio := wav([2]float64{0.1, 3}, [2]float64{0, 0.5}, [2]float64{0.2, 3}, [2]float64{0, 0.5}, [2]float64{0.1, 2})
	words := fakeWords{words: []asr.Word{
		{Text: "Hello", Start: 0.5, End: 0.9}, {Text: "there.", Start: 1.0, End: 1.4},
		{Text: "Hi,", Start: 4.0, End: 4.3}, {Text: "how", Start: 4.4, End: 4.6}, {Text: "are", Start: 4.7, End: 4.9}, {Text: "you?", Start: 5.0, End: 5.3},
		{Text: "Fine.", Start: 7.5, End: 8.0},
	}}
	rec := httptest.NewRecorder()
	s.serveSpeakerTranscription(rec, formRequest(t, map[string]string{"diarize": "true"}), audio, "en", words)
	if rec.Code != 200 {
		t.Fatalf("status %d: %s", rec.Code, rec.Body)
	}
	var got SpeakerTranscriptionResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got.Speakers, []string{"S1", "S2"}) {
		t.Fatalf("speakers = %v", got.Speakers)
	}
	want := []SpeakerSegment{
		{Speaker: "S1", Start: 0.5, End: 1.4, Text: "Hello there."},
		{Speaker: "S2", Start: 4.0, End: 5.3, Text: "Hi, how are you?"},
		{Speaker: "S1", Start: 7.5, End: 8.0, Text: "Fine."},
	}
	if !reflect.DeepEqual(got.Segments, want) {
		t.Fatalf("segments = %+v\nwant %+v", got.Segments, want)
	}
	if got.Text != "Hello there. Hi, how are you? Fine." || got.Task != "transcribe" || got.Language != "en" || got.Duration != 9 {
		t.Fatalf("envelope = %+v", got)
	}
	turnSpeakers := []string{}
	for _, tr := range got.Turns {
		turnSpeakers = append(turnSpeakers, tr.Speaker)
	}
	if !reflect.DeepEqual(turnSpeakers, []string{"S1", "S2", "S1"}) || got.Turns[1].Start < 3.4 || got.Turns[1].End > 7.1 {
		t.Fatalf("turns = %+v", got.Turns)
	}
	// The keys the clients rely on are present.
	for _, key := range []string{`"speakers"`, `"segments"`, `"turns"`, `"speaker":"S1"`, `"start"`, `"end"`, `"text"`} {
		if !strings.Contains(rec.Body.String(), key) {
			t.Fatalf("response lacks %s: %s", key, rec.Body)
		}
	}
}

func TestSpeakerWithoutWordsKeepsLabels(t *testing.T) {
	// The ASR caught only the second A turn: B still counts as S2 (in
	// speakers and turns), and A's words are S1 — labels follow the voices,
	// not the transcript.
	s := speakerServer()
	audio := wav([2]float64{0.1, 3}, [2]float64{0, 0.5}, [2]float64{0.2, 3}, [2]float64{0, 0.5}, [2]float64{0.1, 2})
	rec := httptest.NewRecorder()
	s.serveSpeakerTranscription(rec, formRequest(t, nil), audio, "en", fakeWords{words: []asr.Word{{Text: "Fine.", Start: 7.5, End: 8.0}}})
	var got SpeakerTranscriptionResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got.Speakers, []string{"S1", "S2"}) || len(got.Segments) != 1 || got.Segments[0].Speaker != "S1" || len(got.Turns) != 3 {
		t.Fatalf("response = %+v", got)
	}
}

func TestSpeakerTranscriptionHints(t *testing.T) {
	cases := []struct {
		fields map[string]string
		want   speakers.Options
		bad    bool
	}{
		{map[string]string{}, speakers.Options{}, false},
		{map[string]string{"num_speakers": "3"}, speakers.Options{NumSpeakers: 3}, false},
		{map[string]string{"num_speakers": "2", "min_speakers": "1", "max_speakers": "5"}, speakers.Options{NumSpeakers: 2}, false},
		{map[string]string{"min_speakers": "2", "max_speakers": "4"}, speakers.Options{MinSpeakers: 2, MaxSpeakers: 4}, false},
		{map[string]string{"num_speakers": "two"}, speakers.Options{}, true},
		{map[string]string{"num_speakers": "0"}, speakers.Options{}, true},
		{map[string]string{"max_speakers": "99"}, speakers.Options{}, true},
		{map[string]string{"min_speakers": "5", "max_speakers": "2"}, speakers.Options{}, true},
	}
	for _, c := range cases {
		got, err := parseSpeakerHints(formRequest(t, c.fields))
		if (err != nil) != c.bad {
			t.Errorf("%v: err = %v, bad = %v", c.fields, err, c.bad)
			continue
		}
		if !c.bad && got != c.want {
			t.Errorf("%v: hints %+v, want %+v", c.fields, got, c.want)
		}
	}
	// A bad hint is a 400 before any audio work.
	rec := httptest.NewRecorder()
	speakerServer().serveSpeakerTranscription(rec, formRequest(t, map[string]string{"num_speakers": "x"}), wav([2]float64{0.1, 1}), "en", fakeWords{})
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "num_speakers") {
		t.Fatalf("bad hint: %d %s", rec.Code, rec.Body)
	}
}

func TestSpeakerTranscriptionErrors(t *testing.T) {
	s := speakerServer()
	rec := httptest.NewRecorder()
	s.serveSpeakerTranscription(rec, formRequest(t, nil), []byte("not audio"), "en", fakeWords{})
	if rec.Code != 400 {
		t.Fatalf("garbage audio: %d %s", rec.Code, rec.Body)
	}
	rec = httptest.NewRecorder()
	s.serveSpeakerTranscription(rec, formRequest(t, nil), wav([2]float64{0.1, 2}), "en", fakeWords{err: errors.New("decoder died")})
	if rec.Code != 500 || !strings.Contains(rec.Body.String(), "Transcription failed") {
		t.Fatalf("ASR failure: %d %s", rec.Code, rec.Body)
	}
}

func TestSilentAudioReturnsEmptyLists(t *testing.T) {
	rec := httptest.NewRecorder()
	speakerServer().serveSpeakerTranscription(rec, formRequest(t, nil), wav([2]float64{0, 1}), "en", fakeWords{})
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"speakers":[]`) || !strings.Contains(rec.Body.String(), `"segments":[]`) || !strings.Contains(rec.Body.String(), `"turns":[]`) {
		t.Fatalf("silence: %d %s", rec.Code, rec.Body)
	}
}

func TestAudioCapabilities(t *testing.T) {
	get := func(s *Server) AudioCapabilities {
		rec := httptest.NewRecorder()
		s.handleAudioCapabilities(rec, httptest.NewRequest("GET", "/v1/audio/capabilities", nil))
		if rec.Code != 200 {
			t.Fatalf("status %d", rec.Code)
		}
		var c AudioCapabilities
		if err := json.Unmarshal(rec.Body.Bytes(), &c); err != nil {
			t.Fatal(err)
		}
		return c
	}
	if c := get(&Server{}); c.Object != "audio.capabilities" || c.Diarization.Enabled {
		t.Fatalf("no diarizer: %+v", c)
	}
	c := get(speakerServer())
	if !c.Diarization.Enabled || c.Diarization.Method != "embedding-clustering" || c.Diarization.MaxSpeakers != speakers.MaxSpeakersLimit {
		t.Fatalf("with diarizer: %+v", c)
	}
	rec := httptest.NewRecorder()
	(&Server{}).handleAudioCapabilities(rec, httptest.NewRequest("POST", "/v1/audio/capabilities", nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST: %d", rec.Code)
	}
}

func TestNewDigbySpeakersOffWithoutModelOrWhenDisabled(t *testing.T) {
	dir := t.TempDir()
	t.Setenv(envSpeakerModel, "")
	d, err := newDigbySpeakers(Config{ModelsDir: dir})
	if err != nil || d != nil {
		t.Fatalf("missing model: %v, %v", d, err)
	}
	t.Setenv(envSpeakerDiarization, "false")
	t.Setenv(envSpeakerModel, "/does/not/matter.onnx")
	if d, err := newDigbySpeakers(Config{ModelsDir: dir}); err != nil || d != nil {
		t.Fatalf("disabled: %v, %v", d, err)
	}
}
