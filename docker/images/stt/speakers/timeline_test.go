// SPDX-License-Identifier: Apache-2.0

package speakers

import (
	"math"
	"reflect"
	"testing"
)

func near(a, b float64) bool { return math.Abs(a-b) < 1e-6 }

func TestRegionsFromProbsHysteresisBridgingAndPadding(t *testing.T) {
	opt := DefaultConfig().VAD
	// 0.1 s frames. Speech 1.0–2.0 s, a 0.2 s dip (bridged: < 0.3 s), speech
	// 2.2–3.0 s; a 0.1 s blip at 4.0 s (dropped: < 0.25 s); speech 5.0–6.0 s
	// whose middle dips only to 0.4 (above the off threshold: stays open).
	probs := make([]float32, 70)
	set := func(from, to int, p float32) {
		for i := from; i < to; i++ {
			probs[i] = p
		}
	}
	set(10, 20, 0.9)
	set(22, 30, 0.9)
	set(40, 41, 0.95)
	set(50, 60, 0.8)
	set(54, 56, 0.4)
	got := RegionsFromProbs(probs, 0.1, 7.0, opt)
	want := []Region{{0.95, 3.05}, {4.95, 6.05}}
	if len(got) != len(want) {
		t.Fatalf("regions = %+v, want %+v", got, want)
	}
	for i := range want {
		if !near(got[i].Start, want[i].Start) || !near(got[i].End, want[i].End) {
			t.Fatalf("regions = %+v, want %+v", got, want)
		}
	}
	// Padding is clamped to the audio.
	edge := RegionsFromProbs([]float32{0.9, 0.9, 0.9, 0.9}, 0.1, 0.4, opt)
	if len(edge) != 1 || edge[0].Start != 0 || edge[0].End != 0.4 {
		t.Fatalf("edge regions = %+v", edge)
	}
}

func TestEnergyProbabilities(t *testing.T) {
	s := make([]float32, 512*20)
	for i := 512 * 5; i < 512*10; i++ {
		s[i] = float32(0.3 * math.Sin(float64(i)*0.2))
	}
	p := energyProbabilities(s, 512)
	for i, v := range p {
		loud := i >= 5 && i < 10
		if (v == 1) != loud {
			t.Fatalf("frame %d prob %.0f, loud=%v", i, v, loud)
		}
	}
}

func TestPlanWindows(t *testing.T) {
	regions := []Region{{0, 0.8}, {1, 2.2}, {3, 6.2}}
	got := PlanWindows(regions, 1.5, 0.75, 1.0, 0)
	// Region 0 is under 1 s: no window. Region 1 (1.2 s) gets one window
	// covering it. Region 2 (3.2 s) gets windows at 3.0, 3.75 and 4.5 ending
	// at 6.0; its 0.2 s tail is under window/4 (0.375 s): no extra window.
	want := []Window{{1, 2.2, 1}, {3, 4.5, 2}, {3.75, 5.25, 2}, {4.5, 6.0, 2}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("windows = %+v\nwant %+v", got, want)
	}

	// A longer tail gets an end-aligned window.
	got = PlanWindows([]Region{{0, 3.0}}, 1.5, 0.75, 1.0, 0)
	if last := got[len(got)-1]; !near(last.End, 3.0) || !near(last.Start, 1.5) {
		t.Fatalf("tail window = %+v (all %+v)", last, got)
	}
	got = PlanWindows([]Region{{0, 3.6}}, 1.5, 0.75, 1.0, 0)
	if last := got[len(got)-1]; !near(last.End, 3.6) || !near(last.Start, 2.1) {
		t.Fatalf("tail window = %+v (all %+v)", last, got)
	}

	// The cap stretches the hop: 600 s of speech at most 100 windows.
	capped := PlanWindows([]Region{{0, 600}}, 1.5, 0.75, 1.0, 100)
	if len(capped) > 101 || len(capped) < 95 {
		t.Fatalf("capped plan has %d windows", len(capped))
	}
}

func TestTurnsFromWindows(t *testing.T) {
	regions := []Region{{0, 4.5}, {5, 5.6}, {6, 9}}
	wins := []Window{
		{0, 1.5, 0}, {0.75, 2.25, 0}, {1.5, 3.0, 0}, {2.25, 3.75, 0}, {3.0, 4.5, 0},
		{6, 7.5, 2}, {6.75, 8.25, 2}, {7.5, 9, 2},
	}
	labels := []int{0, 0, 1, 1, 1, 1, 1, 1}
	got := TurnsFromWindows(regions, wins, labels)
	// Region 0: boundary between window 1 (centre 1.5) and window 2 (centre
	// 2.25) → 1.875. Region 1 has no window: nearest window by centre is
	// window 4 (centre 3.75) → speaker 1, and it is contiguous with nothing.
	want := []Turn{{0, 1.875, 0}, {1.875, 4.5, 1}, {5, 5.6, 1}, {6, 9, 1}}
	if len(got) != len(want) {
		t.Fatalf("turns = %+v\nwant %+v", got, want)
	}
	for i := range want {
		if !near(got[i].Start, want[i].Start) || !near(got[i].End, want[i].End) || got[i].Speaker != want[i].Speaker {
			t.Fatalf("turns = %+v\nwant %+v", got, want)
		}
	}
	if TurnsFromWindows(regions, nil, nil) != nil {
		t.Fatal("no windows must give no turns")
	}
}

func TestSmoothLabelsRemovesSingleFlips(t *testing.T) {
	wins := []Window{{0, 1, 0}, {1, 2, 0}, {2, 3, 0}, {3, 4, 1}, {4, 5, 1}, {5, 6, 1}}
	got := smoothLabels(wins, []int{0, 1, 0, 1, 0, 1})
	// Window 1 flips back to 0. Window 4's neighbours are in region 1 and
	// agree (1, 1): it becomes 1. Window 3 is a region edge: untouched.
	want := []int{0, 0, 0, 1, 1, 1}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("smoothed = %v, want %v", got, want)
	}
}
