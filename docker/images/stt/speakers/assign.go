// SPDX-License-Identifier: Apache-2.0

package speakers

import (
	"math"
	"sort"
	"strconv"
	"strings"
)

// Word is one transcribed word with its time span in seconds (the ASR
// decoder's own token timings).
type Word struct {
	Text       string
	Start, End float64
}

// Segment is a speaker-attributed piece of transcript.
type Segment struct {
	Speaker    int
	Start, End float64
	Text       string
}

const (
	// wordPad widens a word's span when matching it against turns: ASR word
	// timings and VAD/window boundaries jitter by a frame or two.
	wordPad = 0.1
	// segmentGap closes a segment on a pause this long, like the server's own
	// timed segments (8 encoder frames of 80 ms).
	segmentGap = 0.64
	// segmentMax bounds one segment's span (the server's own 30 s cap).
	segmentMax = 30.0
)

// Label is the public name of speaker i: S1, S2, …
func Label(i int) string { return "S" + strconv.Itoa(i+1) }

// SpeakerAt returns the speaker whose turns overlap [start, end] the most
// (ties go to the earlier turn). A span that touches no turn — speech the VAD
// missed — takes the nearest turn's speaker. -1 when there are no turns.
func SpeakerAt(start, end float64, turns []Turn) int {
	if len(turns) == 0 {
		return -1
	}
	s, e := start-wordPad, end+wordPad
	overlap := map[int]float64{}
	order := []int{}
	for _, t := range turns {
		o := math.Min(e, t.End) - math.Max(s, t.Start)
		if o <= 0 {
			continue
		}
		if _, seen := overlap[t.Speaker]; !seen {
			order = append(order, t.Speaker)
		}
		overlap[t.Speaker] += o
	}
	if len(order) > 0 {
		best := order[0]
		for _, spk := range order[1:] {
			if overlap[spk] > overlap[best] {
				best = spk
			}
		}
		return best
	}
	best, bestD := turns[0].Speaker, math.Inf(1)
	for _, t := range turns {
		d := math.Max(t.Start-end, start-t.End)
		if d < bestD {
			best, bestD = t.Speaker, d
		}
	}
	return best
}

// NormalizeTurns sorts turns by start and renumbers speakers 0..K-1 in order
// of first appearance in time, so S1 is whoever speaks first and labels have
// no gaps (smoothing or outlier folding can remove a cluster).
func NormalizeTurns(turns []Turn) []Turn {
	out := append([]Turn(nil), turns...)
	sort.SliceStable(out, func(i, j int) bool { return out[i].Start < out[j].Start })
	ids := map[int]int{}
	for i := range out {
		id, ok := ids[out[i].Speaker]
		if !ok {
			id = len(ids)
			ids[out[i].Speaker] = id
		}
		out[i].Speaker = id
	}
	return out
}

// NumTurnSpeakers is how many distinct speakers the turns name.
func NumTurnSpeakers(turns []Turn) int {
	seen := map[int]bool{}
	for _, t := range turns {
		seen[t.Speaker] = true
	}
	return len(seen)
}

// AssignWords attributes every word to a speaker (SpeakerAt) and groups the
// words into segments. A segment closes when the speaker changes — so a
// sentence that spans a turn boundary is split at the word where the voice
// changes — and, within one speaker, at sentence-final punctuation, at a
// pause of segmentGap, or after segmentMax seconds. Segments keep the turns'
// speaker numbers (NormalizeTurns them first), so a voice the ASR produced no
// words for still keeps its place in S1, S2, …. With no turns at all every
// word is speaker 0.
func AssignWords(words []Word, turns []Turn) []Segment {
	var segs []Segment
	var prev Word
	for i, w := range words {
		spk := SpeakerAt(w.Start, w.End, turns)
		if spk < 0 {
			spk = 0
		}
		if n := len(segs); n > 0 && i > 0 {
			cur := &segs[n-1]
			sameRun := cur.Speaker == spk &&
				!endsSentence(prev.Text) &&
				w.Start-prev.End < segmentGap &&
				w.End-cur.Start <= segmentMax
			if sameRun {
				cur.Text += " " + w.Text
				if w.End > cur.End {
					cur.End = w.End
				}
				prev = w
				continue
			}
		}
		segs = append(segs, Segment{Speaker: spk, Start: w.Start, End: w.End, Text: w.Text})
		prev = w
	}
	return segs
}

func endsSentence(text string) bool {
	t := strings.TrimRight(text, " \t \"'”’)]")
	return strings.HasSuffix(t, ".") || strings.HasSuffix(t, "!") ||
		strings.HasSuffix(t, "?") || strings.HasSuffix(t, "…")
}
