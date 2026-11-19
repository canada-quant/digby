// SPDX-License-Identifier: Apache-2.0

package speakers

import (
	"reflect"
	"testing"
)

func TestSpeakerAtOverlap(t *testing.T) {
	turns := []Turn{{0, 4, 0}, {4, 9, 1}, {9.5, 12, 0}}
	cases := []struct {
		name       string
		start, end float64
		want       int
	}{
		{"inside the first turn", 1, 2, 0},
		{"inside the second turn", 5, 6, 1},
		{"straddles 0|1, mostly in 1", 3.6, 5.0, 1},
		{"straddles 0|1, mostly in 0", 3.0, 4.3, 0},
		{"in the VAD gap, nearer the third turn", 9.3, 9.45, 0},
		{"past the end: nearest turn", 13, 14, 0},
		{"before the start: nearest turn", -2, -1.5, 0},
	}
	for _, c := range cases {
		if got := SpeakerAt(c.start, c.end, turns); got != c.want {
			t.Errorf("%s: SpeakerAt(%.2f, %.2f) = %d, want %d", c.name, c.start, c.end, got, c.want)
		}
	}
	if got := SpeakerAt(1, 2, nil); got != -1 {
		t.Errorf("no turns: %d, want -1", got)
	}
	// Equal overlap: the earlier turn wins (deterministic).
	if got := SpeakerAt(3.5, 4.5, []Turn{{0, 4, 1}, {4, 8, 0}}); got != 1 {
		t.Errorf("tie: %d, want the earlier turn's speaker 1", got)
	}
}

func TestAssignWordsSplitsSentenceAtTurnBoundary(t *testing.T) {
	// One unpunctuated run of words; the voice changes at 2.0 s. The words
	// before the boundary stay with S1, the rest go to S2 — the segment is
	// split at the word, not attributed wholesale to one speaker.
	turns := []Turn{{0, 2.0, 0}, {2.0, 5, 1}}
	words := []Word{
		{"so", 0.2, 0.4}, {"what", 0.5, 0.8}, {"do", 0.9, 1.1}, {"you", 1.2, 1.5}, {"think", 1.55, 1.9},
		{"honestly", 2.1, 2.6}, {"it", 2.7, 2.8}, {"works", 2.9, 3.3},
	}
	got := AssignWords(words, turns)
	want := []Segment{
		{Speaker: 0, Start: 0.2, End: 1.9, Text: "so what do you think"},
		{Speaker: 1, Start: 2.1, End: 3.3, Text: "honestly it works"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("segments = %+v\nwant %+v", got, want)
	}
}

func TestAssignWordsWordStraddlingBoundaryGoesToMajority(t *testing.T) {
	turns := []Turn{{0, 2.0, 0}, {2.0, 5, 1}}
	words := []Word{{"alpha", 0.5, 1.0}, {"bravo", 1.9, 2.6}, {"charlie", 2.8, 3.2}}
	got := AssignWords(words, turns)
	if len(got) != 2 || got[0].Text != "alpha" || got[1].Text != "bravo charlie" || got[1].Speaker != 1 {
		t.Fatalf("segments = %+v", got)
	}
}

func TestAssignWordsSegmentBreaks(t *testing.T) {
	turns := []Turn{{0, 60, 0}}
	words := []Word{
		{"Hello", 0.0, 0.3}, {"there.", 0.4, 0.7}, // sentence end closes
		{"Next", 0.8, 1.0}, {"bit", 1.1, 1.3}, // pause >= 0.64 s closes
		{"after", 2.5, 2.8}, {"pause", 2.9, 3.1},
	}
	got := AssignWords(words, turns)
	texts := []string{}
	for _, s := range got {
		texts = append(texts, s.Text)
		if s.Speaker != 0 {
			t.Fatalf("single speaker got %+v", got)
		}
	}
	want := []string{"Hello there.", "Next bit", "after pause"}
	if !reflect.DeepEqual(texts, want) {
		t.Fatalf("texts = %q, want %q", texts, want)
	}

	// A punctuation-free monologue is still cut every 30 s.
	var long []Word
	for i := 0; i < 70; i++ {
		long = append(long, Word{"w", float64(i) * 0.5, float64(i)*0.5 + 0.4})
	}
	for _, s := range AssignWords(long, turns) {
		if s.End-s.Start > segmentMax {
			t.Fatalf("segment spans %.1f s > %.0f s", s.End-s.Start, segmentMax)
		}
	}
}

func TestNormalizeTurnsAndLabels(t *testing.T) {
	// Cluster ids 3 and 1 (cluster 0 vanished in smoothing), out of order:
	// sorted by time and renumbered so whoever speaks first is S1.
	got := NormalizeTurns([]Turn{{4, 6, 3}, {0, 2, 3}, {2, 4, 1}})
	want := []Turn{{0, 2, 0}, {2, 4, 1}, {4, 6, 0}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("turns = %+v, want %+v", got, want)
	}
	if NumTurnSpeakers(got) != 2 || NumTurnSpeakers(nil) != 0 {
		t.Fatalf("NumTurnSpeakers = %d", NumTurnSpeakers(got))
	}
	if Label(0) != "S1" || Label(11) != "S12" {
		t.Fatalf("labels %s %s", Label(0), Label(11))
	}
}

func TestAssignWordsKeepsTurnSpeakerNumbers(t *testing.T) {
	// S2 (speaker 1) said nothing the ASR caught: S3's words stay S3, so the
	// labels in segments match the turns.
	turns := []Turn{{0, 2, 0}, {2, 4, 1}, {4, 6, 2}}
	got := AssignWords([]Word{{"a", 0.5, 0.8}, {"c", 4.5, 4.8}}, turns)
	if len(got) != 2 || got[0].Speaker != 0 || got[1].Speaker != 2 {
		t.Fatalf("segments = %+v", got)
	}
}

func TestAssignWordsWithoutTurnsIsOneSpeaker(t *testing.T) {
	got := AssignWords([]Word{{"just", 0, 0.2}, {"me", 0.3, 0.5}}, nil)
	if len(got) != 1 || got[0].Speaker != 0 || got[0].Text != "just me" {
		t.Fatalf("segments = %+v", got)
	}
	if AssignWords(nil, []Turn{{0, 1, 0}}) != nil {
		t.Fatal("no words must give no segments")
	}
}
