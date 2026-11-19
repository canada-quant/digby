// SPDX-License-Identifier: Apache-2.0

package speakers

import (
	"math"
	"reflect"
	"sort"
	"testing"
)

// lcg is a tiny deterministic generator so the fixed embeddings are the same
// on every run and platform.
type lcg uint64

func (r *lcg) next() float64 {
	*r = *r*6364136223846793005 + 1442695040888963407
	return float64(uint64(*r)>>11)/float64(1<<53)*2 - 1 // [-1, 1)
}

const dim = 16

// basis returns unit vector i of the embedding space.
func basis(i int) []float32 {
	v := make([]float32, dim)
	v[i] = 1
	return v
}

// mix returns cos·a + sin·b for unit a ⟂ b: a direction whose cosine with a is c.
func mix(a, b []float32, c float64) []float32 {
	s := math.Sqrt(1 - c*c)
	v := make([]float32, dim)
	for i := range v {
		v[i] = float32(c)*a[i] + float32(s)*b[i]
	}
	return v
}

// windows returns one jittered embedding per speaker index in seq. noise is
// the jitter amplitude per coordinate (0.15 keeps same-speaker cosine ~0.85).
func windows(seq []int, speakers [][]float32, noise float64, seed uint64) [][]float32 {
	r := lcg(seed)
	out := make([][]float32, len(seq))
	for i, s := range seq {
		v := make([]float32, dim)
		for d := range v {
			v[d] = speakers[s][d] + float32(noise*r.next())
		}
		out[i] = v
	}
	return out
}

func defaults() ClusterOptions {
	c := DefaultConfig()
	return ClusterOptions{Threshold: c.Threshold, MaxSpeakers: c.MaxSpeakers, MinClusterSize: c.MinClusterSize}
}

func numClusters(labels []int) int {
	seen := map[int]bool{}
	for _, l := range labels {
		seen[l] = true
	}
	return len(seen)
}

func TestClusterTwoSpeakersAlternating(t *testing.T) {
	seq := []int{0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 1, 1, 1}
	emb := windows(seq, [][]float32{basis(0), basis(1)}, 0.15, 1)
	got := Cluster(emb, defaults())
	if !reflect.DeepEqual(got, seq) {
		t.Fatalf("labels = %v, want %v", got, seq)
	}
}

func TestClusterThreeSpeakersFirstAppearanceOrder(t *testing.T) {
	// Speaker 2 talks first: it must be labelled 0 (S1) — labels follow
	// first appearance, not embedding identity.
	seq := []int{2, 2, 2, 0, 0, 0, 1, 1, 1, 2, 2, 0, 0, 0, 1, 1, 1}
	emb := windows(seq, [][]float32{basis(0), basis(1), basis(2)}, 0.15, 2)
	got := Cluster(emb, defaults())
	want := []int{0, 0, 0, 1, 1, 1, 2, 2, 2, 0, 0, 1, 1, 1, 2, 2, 2}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("labels = %v, want %v", got, want)
	}
}

func TestClusterSingleSpeaker(t *testing.T) {
	seq := make([]int, 30)
	emb := windows(seq, [][]float32{basis(3)}, 0.25, 3)
	got := Cluster(emb, defaults())
	if numClusters(got) != 1 {
		t.Fatalf("one voice split into %d speakers: %v", numClusters(got), got)
	}
}

func TestClusterThresholdDecidesCount(t *testing.T) {
	// Two voices whose directions have cosine 0.6: one speaker under a 0.5
	// threshold, two under 0.75.
	a := basis(0)
	b := mix(basis(0), basis(1), 0.6)
	seq := []int{0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 1, 1}
	emb := windows(seq, [][]float32{a, b}, 0.05, 4)

	opt := defaults()
	opt.Threshold = 0.5
	if got := Cluster(emb, opt); numClusters(got) != 1 {
		t.Fatalf("threshold 0.5: %d speakers (%v), want 1", numClusters(got), got)
	}
	opt.Threshold = 0.75
	if got := Cluster(emb, opt); !reflect.DeepEqual(got, seq) {
		t.Fatalf("threshold 0.75: labels %v, want %v", got, seq)
	}
}

func TestClusterNumSpeakersHint(t *testing.T) {
	a := basis(0)
	b := mix(basis(0), basis(1), 0.6)
	seq := []int{0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 1, 1}
	emb := windows(seq, [][]float32{a, b}, 0.05, 5)

	// The threshold alone merges the two similar voices; the hint splits them.
	opt := defaults()
	opt.Threshold = 0.5
	opt.NumSpeakers = 2
	if got := Cluster(emb, opt); !reflect.DeepEqual(got, seq) {
		t.Fatalf("num_speakers=2: labels %v, want %v", got, seq)
	}

	// A hint below the true count merges the two closest voices.
	three := [][]float32{basis(0), mix(basis(0), basis(1), 0.5), basis(2)}
	seq3 := []int{0, 0, 0, 1, 1, 1, 2, 2, 2, 0, 1, 2}
	emb3 := windows(seq3, three, 0.05, 6)
	opt = defaults()
	opt.NumSpeakers = 2
	got := Cluster(emb3, opt)
	want := []int{0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 1}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("num_speakers=2 on three voices: labels %v, want %v", got, want)
	}

	// A hint above the number of windows is capped at one speaker per window.
	opt.NumSpeakers = 50
	if got := Cluster(emb3[:3], opt); numClusters(got) != 3 {
		t.Fatalf("num_speakers > windows: %v", got)
	}
}

func TestClusterMinMaxBounds(t *testing.T) {
	three := [][]float32{basis(0), basis(1), basis(2)}
	seq := []int{0, 0, 0, 1, 1, 1, 2, 2, 2, 0, 0, 1, 1, 2, 2}
	emb := windows(seq, three, 0.1, 7)

	opt := defaults()
	opt.MaxSpeakers = 2
	if got := Cluster(emb, opt); numClusters(got) != 2 {
		t.Fatalf("max_speakers=2: %d speakers (%v)", numClusters(got), got)
	}

	single := windows(make([]int, 12), [][]float32{basis(4)}, 0.25, 8)
	opt = defaults()
	opt.MinSpeakers = 2
	if got := Cluster(single, opt); numClusters(got) != 2 {
		t.Fatalf("min_speakers=2 on one voice: %d speakers (%v)", numClusters(got), got)
	}

	// min > max collapses to max.
	opt = defaults()
	opt.MinSpeakers, opt.MaxSpeakers = 4, 2
	if got := Cluster(emb, opt); numClusters(got) != 2 {
		t.Fatalf("min 4 / max 2: %d speakers", numClusters(got))
	}
}

func TestClusterFoldsOutliers(t *testing.T) {
	// Two real speakers (8 windows each) and one stray window (a cough) in a
	// third direction. Threshold clustering sees three clusters; the stray one
	// is below MinClusterSize and is folded into its nearest real speaker.
	seq := []int{0, 0, 0, 0, 0, 0, 0, 0, 2, 1, 1, 1, 1, 1, 1, 1, 1}
	voices := [][]float32{basis(0), basis(1), mix(basis(1), basis(5), 0.2)}
	emb := windows(seq, voices, 0.1, 9)

	opt := defaults()
	opt.MinClusterSize = 1 // no folding
	if got := Cluster(emb, opt); numClusters(got) != 3 {
		t.Fatalf("without folding: %d clusters (%v), want 3", numClusters(got), got)
	}
	opt.MinClusterSize = 3
	got := Cluster(emb, opt)
	want := []int{0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("folded labels %v, want %v", got, want)
	}

	// With the hint the stray window must not steal one of the two slots.
	opt.NumSpeakers = 2
	if got := Cluster(emb, opt); !reflect.DeepEqual(got, want) {
		t.Fatalf("num_speakers=2 with an outlier: %v, want %v", got, want)
	}
}

func TestClusterEdgeCases(t *testing.T) {
	if got := Cluster(nil, defaults()); got != nil {
		t.Fatalf("empty input: %v", got)
	}
	if got := Cluster([][]float32{basis(0)}, defaults()); !reflect.DeepEqual(got, []int{0}) {
		t.Fatalf("one window: %v", got)
	}
	// A zero vector (silent window) must not produce NaNs or panic.
	got := Cluster([][]float32{make([]float32, dim), basis(0), basis(0)}, defaults())
	if len(got) != 3 {
		t.Fatalf("zero vector: %v", got)
	}
}

func TestAttachProbesToNearestCentroid(t *testing.T) {
	seq := []int{0, 0, 0, 1, 1, 1}
	emb := windows(seq, [][]float32{basis(0), basis(1)}, 0.1, 10)
	labels := Cluster(emb, defaults())
	probes := windows([]int{1, 0, 1}, [][]float32{basis(0), basis(1)}, 0.3, 11)
	got := AttachProbes(emb, labels, probes)
	if !reflect.DeepEqual(got, []int{1, 0, 1}) {
		t.Fatalf("probe labels %v, want [1 0 1]", got)
	}
	if got := AttachProbes(nil, nil, probes); !reflect.DeepEqual(got, []int{0, 0, 0}) {
		t.Fatalf("no clusters: %v", got)
	}
	if got := AttachProbes(emb, labels, nil); len(got) != 0 {
		t.Fatalf("no probes: %v", got)
	}
}

// naiveAverageLinkage is the textbook O(n^3) greedy AHC, the reference the
// NN-chain implementation must reproduce merge for merge.
func naiveAverageLinkage(unit [][]float32) []float64 {
	clusters := make([][]int, len(unit))
	for i := range clusters {
		clusters[i] = []int{i}
	}
	var dists []float64
	for len(clusters) > 1 {
		bi, bj, best := 0, 1, math.Inf(1)
		for i := range clusters {
			for j := i + 1; j < len(clusters); j++ {
				s := 0.0
				for _, p := range clusters[i] {
					for _, q := range clusters[j] {
						s += 1 - dot(unit[p], unit[q])
					}
				}
				s /= float64(len(clusters[i]) * len(clusters[j]))
				if s < best {
					bi, bj, best = i, j, s
				}
			}
		}
		dists = append(dists, best)
		clusters[bi] = append(clusters[bi], clusters[bj]...)
		clusters = append(clusters[:bj], clusters[bj+1:]...)
	}
	return dists
}

func TestLinkageMatchesNaiveAHC(t *testing.T) {
	r := lcg(42)
	emb := make([][]float32, 40)
	for i := range emb {
		v := make([]float32, dim)
		for d := range v {
			v[d] = float32(r.next())
		}
		emb[i] = v
	}
	unit := normalize(emb)
	got := linkage(unit)
	want := naiveAverageLinkage(unit)
	if len(got) != len(want) {
		t.Fatalf("%d merges, want %d", len(got), len(want))
	}
	gd := make([]float64, len(got))
	for i, m := range got {
		gd[i] = m.dist
	}
	sort.Float64s(want)
	for i := range want {
		if math.Abs(gd[i]-want[i]) > 1e-4 {
			t.Fatalf("merge %d at %.6f, naive AHC %.6f", i, gd[i], want[i])
		}
	}
}
