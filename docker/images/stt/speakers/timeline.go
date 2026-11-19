// SPDX-License-Identifier: Apache-2.0

package speakers

import (
	"math"
	"sort"
)

// Window is one embedding analysis window inside a speech region.
type Window struct {
	Start, End float64
	Region     int // index into the regions the window was planned from
}

func (w Window) center() float64 { return (w.Start + w.End) / 2 }

// Turn is a stretch of audio attributed to one speaker (0-based, in order of
// first appearance).
type Turn struct {
	Start, End float64
	Speaker    int
}

// PlanWindows lays fixed-length windows over the speech regions: `window`
// seconds every `hop` seconds. A region shorter than `window` but at least
// `minWindow` long gets one window covering it; shorter regions get none (too
// little audio for a reliable voiceprint — they inherit a neighbour's speaker
// later). A tail longer than a quarter window gets a final window aligned to
// the region's end. When the plan would exceed maxWindows the hop grows so
// the clustering stays O(maxWindows^2) on hour-long audio.
func PlanWindows(regions []Region, window, hop, minWindow float64, maxWindows int) []Window {
	speech := 0.0
	for _, r := range regions {
		if d := r.End - r.Start; d >= minWindow {
			speech += d
		}
	}
	if maxWindows > 0 && speech/hop > float64(maxWindows) {
		hop = speech / float64(maxWindows)
	}
	var out []Window
	for ri, r := range regions {
		d := r.End - r.Start
		switch {
		case d < minWindow:
			continue
		case d <= window:
			out = append(out, Window{r.Start, r.End, ri})
			continue
		}
		var last Window
		for t := r.Start; t+window <= r.End+1e-9; t += hop {
			last = Window{t, t + window, ri}
			out = append(out, last)
		}
		if r.End-last.End > window/4 {
			out = append(out, Window{r.End - window, r.End, ri})
		}
	}
	return out
}

// PlanProbes gives each region too short for PlanWindows (minProbe <= d <
// minWindow) one window covering it. Probe windows are not clustered — a
// sub-second voiceprint is too noisy to found a speaker — but are attached to
// the nearest speaker centroid afterwards (AttachProbes), which places a
// short "yes" or "right" far better than proximity in time does.
func PlanProbes(regions []Region, minProbe, minWindow float64) []Window {
	var out []Window
	for ri, r := range regions {
		if d := r.End - r.Start; d >= minProbe && d < minWindow {
			out = append(out, Window{r.Start, r.End, ri})
		}
	}
	return out
}

// smoothLabels removes single-window flips: a window whose two neighbours in
// the same region agree with each other but not with it takes their label.
func smoothLabels(wins []Window, labels []int) []int {
	out := append([]int(nil), labels...)
	for i := 1; i+1 < len(wins); i++ {
		if wins[i-1].Region != wins[i].Region || wins[i+1].Region != wins[i].Region {
			continue
		}
		if labels[i-1] == labels[i+1] && labels[i] != labels[i-1] {
			out[i] = labels[i-1]
		}
	}
	return out
}

// TurnsFromWindows turns labelled windows back into speaker turns over the
// speech regions. Inside a region each window owns the span between the
// midpoints to its neighbours' centres (so overlapping windows split the
// difference); a region with no window takes the label of the window nearest
// in time. Adjacent spans of the same speaker merge.
func TurnsFromWindows(regions []Region, wins []Window, labels []int) []Turn {
	if len(wins) == 0 || len(wins) != len(labels) {
		return nil
	}
	// Windows may arrive as clustered windows followed by probes: put them
	// back in time order (stable, so equal starts keep their order).
	order := make([]int, len(wins))
	for i := range order {
		order[i] = i
	}
	sort.SliceStable(order, func(a, b int) bool { return wins[order[a]].Start < wins[order[b]].Start })
	sortedWins := make([]Window, len(wins))
	sortedLabels := make([]int, len(wins))
	for k, i := range order {
		sortedWins[k], sortedLabels[k] = wins[i], labels[i]
	}
	wins = sortedWins
	labels = smoothLabels(wins, sortedLabels)
	byRegion := make(map[int][]int, len(regions))
	for i, w := range wins {
		byRegion[w.Region] = append(byRegion[w.Region], i)
	}
	var turns []Turn
	push := func(start, end float64, spk int) {
		if end <= start {
			return
		}
		if n := len(turns); n > 0 && turns[n-1].Speaker == spk && start-turns[n-1].End < 1e-6 {
			turns[n-1].End = end
			return
		}
		turns = append(turns, Turn{start, end, spk})
	}
	for ri, r := range regions {
		idx := byRegion[ri]
		if len(idx) == 0 {
			mid := (r.Start + r.End) / 2
			best, bestD := 0, math.Inf(1)
			for i, w := range wins {
				if d := math.Abs(w.center() - mid); d < bestD {
					best, bestD = i, d
				}
			}
			push(r.Start, r.End, labels[best])
			continue
		}
		for k, i := range idx {
			start, end := r.Start, r.End
			if k > 0 {
				start = (wins[idx[k-1]].center() + wins[i].center()) / 2
			}
			if k+1 < len(idx) {
				end = (wins[i].center() + wins[idx[k+1]].center()) / 2
			}
			push(start, end, labels[i])
		}
	}
	return turns
}
