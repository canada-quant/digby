// SPDX-License-Identifier: Apache-2.0

package speakers

import (
	"math"
	"sort"
)

// Region is a stretch of speech, in seconds from the start of the audio.
type Region struct {
	Start, End float64
}

// VADOptions turns per-frame speech probabilities into speech regions.
type VADOptions struct {
	// OnThreshold opens a region, OffThreshold closes it (hysteresis, as
	// Silero's own get_speech_timestamps does with threshold-0.15).
	OnThreshold, OffThreshold float32
	// MinSilence: gaps shorter than this inside speech are bridged.
	MinSilence float64
	// MinSpeech: regions shorter than this (clicks, breaths) are dropped.
	MinSpeech float64
	// Pad widens every region on both sides, then overlaps are merged.
	Pad float64
}

// RegionsFromProbs converts per-frame speech probabilities (one per
// frameSec seconds) into padded, merged speech regions clamped to
// [0, duration].
func RegionsFromProbs(probs []float32, frameSec, duration float64, opt VADOptions) []Region {
	var raw []Region
	on, start := false, 0
	for i, p := range probs {
		switch {
		case !on && p >= opt.OnThreshold:
			on, start = true, i
		case on && p < opt.OffThreshold:
			raw = append(raw, Region{float64(start) * frameSec, float64(i) * frameSec})
			on = false
		}
	}
	if on {
		raw = append(raw, Region{float64(start) * frameSec, float64(len(probs)) * frameSec})
	}

	var bridged []Region
	for _, r := range raw {
		if n := len(bridged); n > 0 && r.Start-bridged[n-1].End < opt.MinSilence {
			bridged[n-1].End = r.End
			continue
		}
		bridged = append(bridged, r)
	}

	var out []Region
	for _, r := range bridged {
		if r.End-r.Start < opt.MinSpeech {
			continue
		}
		r.Start = math.Max(0, r.Start-opt.Pad)
		r.End = math.Min(duration, r.End+opt.Pad)
		if n := len(out); n > 0 && r.Start <= out[n-1].End {
			out[n-1].End = math.Max(out[n-1].End, r.End)
			continue
		}
		out = append(out, r)
	}
	return out
}

// energyProbabilities is the fallback when no VAD model is available: a
// frame counts as speech when its level is 12 dB above the quiet floor (the
// 10th percentile frame). Cruder than Silero but never fails.
func energyProbabilities(samples []float32, frame int) []float32 {
	n := len(samples) / frame
	if n == 0 {
		return nil
	}
	db := make([]float64, n)
	for i := 0; i < n; i++ {
		var s float64
		for _, v := range samples[i*frame : (i+1)*frame] {
			s += float64(v) * float64(v)
		}
		db[i] = 10 * math.Log10(s/float64(frame)+1e-10)
	}
	sorted := append([]float64(nil), db...)
	sort.Float64s(sorted)
	floor := sorted[n/10]
	probs := make([]float32, n)
	for i, v := range db {
		if v > floor+12 && v > -60 {
			probs[i] = 1
		}
	}
	return probs
}
