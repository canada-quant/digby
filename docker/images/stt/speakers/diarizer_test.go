// SPDX-License-Identifier: Apache-2.0

package speakers

import (
	"context"
	"errors"
	"math"
	"testing"
)

// Fakes: a "voice" is a constant sample level. The fake VAD calls any
// non-silent 32 ms frame speech; the fake embedder maps a window's level to a
// fixed direction per voice, so the pipeline's plumbing (regions → windows →
// batches → clustering → turns → word assignment) is tested without models.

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

type levelEmbedder struct {
	calls, windows int
	batchSizes     []int
}

func (e *levelEmbedder) Close() {}
func (e *levelEmbedder) Embed(ws [][]float32) ([][]float32, error) {
	e.calls++
	e.windows += len(ws)
	e.batchSizes = append(e.batchSizes, len(ws))
	out := make([][]float32, len(ws))
	for i, w := range ws {
		var sum float64
		for _, v := range w {
			sum += float64(v)
		}
		level := sum / float64(len(w))
		voice := int(math.Round(level*10)) - 1 // level 0.1 → voice 0, 0.2 → 1, …
		v := make([]float32, dim)
		v[voice] = 1
		v[dim-1] = float32(0.05 * float64(i%3)) // a little jitter
		out[i] = v
	}
	return out, nil
}

// conversation builds audio from (voice level, seconds) parts; level 0 is silence.
func conversation(parts ...[2]float64) []float32 {
	var s []float32
	for _, p := range parts {
		n := int(p[1] * 16000)
		for i := 0; i < n; i++ {
			s = append(s, float32(p[0]))
		}
	}
	return s
}

func TestDiarizePipelineThreeTurnsTwoVoices(t *testing.T) {
	audio := conversation([2]float64{0.1, 4}, [2]float64{0, 0.5}, [2]float64{0.2, 4.5}, [2]float64{0, 0.5}, [2]float64{0.1, 3})
	emb := &levelEmbedder{}
	d := NewWith(levelVAD{}, emb, DefaultConfig(), 2)
	turns, err := d.Diarize(context.Background(), audio, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if len(turns) != 3 || turns[0].Speaker != 0 || turns[1].Speaker != 1 || turns[2].Speaker != 0 {
		t.Fatalf("turns = %+v, want A B A", turns)
	}
	if math.Abs(turns[1].Start-4.5) > 0.1 || math.Abs(turns[1].End-9.0) > 0.1 {
		t.Fatalf("B's turn = %+v, want ≈ 4.5–9.0", turns[1])
	}
	for _, b := range emb.batchSizes {
		if b > DefaultConfig().BatchSize {
			t.Fatalf("batch of %d windows exceeds BatchSize", b)
		}
	}

	words := []Word{{"hi", 1, 1.4}, {"there.", 1.5, 2}, {"hello", 5, 5.5}, {"back", 6, 6.3}, {"bye", 10, 10.4}}
	segs := AssignWords(words, turns)
	got := []string{}
	for _, s := range segs {
		got = append(got, Label(s.Speaker)+":"+s.Text)
	}
	want := []string{"S1:hi there.", "S2:hello back", "S1:bye"}
	if len(got) != len(want) {
		t.Fatalf("segments %q, want %q", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("segments %q, want %q", got, want)
		}
	}
}

func TestDiarizeHintsReachTheClustering(t *testing.T) {
	audio := conversation([2]float64{0.1, 3}, [2]float64{0, 0.5}, [2]float64{0.2, 3}, [2]float64{0, 0.5}, [2]float64{0.3, 3})
	d := NewWith(levelVAD{}, &levelEmbedder{}, DefaultConfig(), 1)
	count := func(turns []Turn) int {
		seen := map[int]bool{}
		for _, tr := range turns {
			seen[tr.Speaker] = true
		}
		return len(seen)
	}
	turns, _ := d.Diarize(context.Background(), audio, Options{})
	if count(turns) != 3 {
		t.Fatalf("auto: %d speakers, want 3", count(turns))
	}
	turns, _ = d.Diarize(context.Background(), audio, Options{NumSpeakers: 2})
	if count(turns) != 2 {
		t.Fatalf("num_speakers=2: %d speakers", count(turns))
	}
	turns, _ = d.Diarize(context.Background(), audio, Options{MaxSpeakers: 1})
	if count(turns) != 1 {
		t.Fatalf("max_speakers=1: %d speakers", count(turns))
	}
	// min_speakers above the default ceiling of 8 is honoured, not capped.
	if o := d.clusterOptions(Options{MinSpeakers: 10}); o.MaxSpeakers != MaxSpeakersLimit {
		t.Fatalf("min 10 → max %d", o.MaxSpeakers)
	}
}

func TestDiarizeShortOrSilentAudio(t *testing.T) {
	d := NewWith(levelVAD{}, &levelEmbedder{}, DefaultConfig(), 1)
	turns, err := d.Diarize(context.Background(), conversation([2]float64{0, 2}), Options{})
	if err != nil || len(turns) != 0 {
		t.Fatalf("silence: %+v, %v", turns, err)
	}
	// 0.6 s of speech: only a probe-length region, which is then all there
	// is to cluster — one speaker turn from one embedding.
	emb := &levelEmbedder{}
	d = NewWith(levelVAD{}, emb, DefaultConfig(), 1)
	turns, err = d.Diarize(context.Background(), conversation([2]float64{0, 0.5}, [2]float64{0.1, 0.6}), Options{})
	if err != nil || len(turns) != 1 || turns[0].Speaker != 0 || emb.windows != 1 {
		t.Fatalf("short speech: %+v, %v, embedded windows %d", turns, err, emb.windows)
	}
	// 0.3 s of speech: below the probe length, nothing to embed, one turn.
	emb = &levelEmbedder{}
	d = NewWith(levelVAD{}, emb, DefaultConfig(), 1)
	turns, err = d.Diarize(context.Background(), conversation([2]float64{0, 0.5}, [2]float64{0.1, 0.3}), Options{})
	if err != nil || len(turns) != 1 || turns[0].Speaker != 0 || emb.calls != 0 {
		t.Fatalf("very short speech: %+v, %v, embed calls %d", turns, err, emb.calls)
	}
}

func TestDiarizeShortInterjectionFollowsItsVoiceNotItsNeighbour(t *testing.T) {
	// B talks, A says a 0.7 s "yes" (a probe, not clustered), B again, then A
	// at length. Nearest-in-time would give the "yes" to B; the probe's
	// voiceprint attaches it to A.
	audio := conversation(
		[2]float64{0.2, 3}, [2]float64{0, 0.5}, [2]float64{0.1, 0.7}, [2]float64{0, 0.5},
		[2]float64{0.2, 3}, [2]float64{0, 0.5}, [2]float64{0.1, 3},
	)
	d := NewWith(levelVAD{}, &levelEmbedder{}, DefaultConfig(), 1)
	turns, err := d.Diarize(context.Background(), audio, Options{})
	if err != nil {
		t.Fatal(err)
	}
	yes := SpeakerAt(3.8, 4.0, turns)
	b := SpeakerAt(1, 2, turns)
	a := SpeakerAt(9, 10, turns)
	if yes != a || yes == b {
		t.Fatalf("interjection got speaker %d (A=%d, B=%d); turns %+v", yes, a, b, turns)
	}
}

func TestDiarizeValidatesAndCancels(t *testing.T) {
	d := NewWith(levelVAD{}, &levelEmbedder{}, DefaultConfig(), 1)
	audio := conversation([2]float64{0.1, 3})
	for _, bad := range []Options{{NumSpeakers: -1}, {MaxSpeakers: MaxSpeakersLimit + 1}, {MinSpeakers: 3, MaxSpeakers: 2}} {
		if _, err := d.Diarize(context.Background(), audio, bad); err == nil {
			t.Errorf("options %+v accepted", bad)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := d.Diarize(ctx, audio, Options{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled request: %v", err)
	}
}

type failingEmbedder struct{}

func (failingEmbedder) Close()                                 {}
func (failingEmbedder) Embed([][]float32) ([][]float32, error) { return nil, errors.New("model broke") }

func TestDiarizeSurfacesModelErrors(t *testing.T) {
	d := NewWith(levelVAD{}, failingEmbedder{}, DefaultConfig(), 1)
	if _, err := d.Diarize(context.Background(), conversation([2]float64{0.1, 3}), Options{}); err == nil {
		t.Fatal("embedding failure swallowed")
	}
}
