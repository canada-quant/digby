// SPDX-License-Identifier: Apache-2.0

package speakers

import (
	"math"
	"sort"
)

// ClusterOptions steers Cluster. The zero value is not useful: callers start
// from DefaultConfig's values.
type ClusterOptions struct {
	// Threshold is the average-linkage cosine SIMILARITY above which two
	// clusters are the same speaker. Higher = more speakers. Ignored when
	// NumSpeakers is set.
	Threshold float64
	// NumSpeakers, when > 0, fixes the speaker count (the caller's hint).
	NumSpeakers int
	// MinSpeakers / MaxSpeakers bound the automatic count (0 = unbounded).
	MinSpeakers int
	MaxSpeakers int
	// MinClusterSize: a cluster with fewer windows than this is treated as an
	// outlier (a cough, a laugh, crosstalk) and folded into the most similar
	// real cluster, so it does not become a speaker of its own.
	MinClusterSize int
}

// merge is one step of the dendrogram: the clusters holding points a and b
// joined at average cosine distance dist.
type merge struct {
	a, b int
	dist float64
}

// Cluster groups L2-normalisable embeddings (one per analysis window, in time
// order) into speakers with agglomerative hierarchical clustering: average
// linkage on cosine distance, built in O(n^2) with the nearest-neighbour chain
// algorithm. The automatic speaker count is where the dendrogram's merge
// distance first exceeds 1-Threshold, clamped to [MinSpeakers, MaxSpeakers];
// NumSpeakers overrides it. Labels are 0..K-1 in order of first appearance.
func Cluster(emb [][]float32, opt ClusterOptions) []int {
	n := len(emb)
	switch n {
	case 0:
		return nil
	case 1:
		return []int{0}
	}
	unit := normalize(emb)
	merges := linkage(unit)

	minSize := opt.MinClusterSize
	if minSize < 1 {
		minSize = 1
	}
	if opt.NumSpeakers > 0 {
		k := opt.NumSpeakers
		if k > n {
			k = n
		}
		return firstAppearance(cutExact(unit, merges, k, minSize))
	}

	maxDist := 1 - opt.Threshold
	within := 0
	for _, m := range merges {
		if m.dist <= maxDist {
			within++
		}
	}
	lo, hi := 1, n
	if opt.MinSpeakers > lo {
		lo = opt.MinSpeakers
	}
	if opt.MaxSpeakers > 0 && opt.MaxSpeakers < hi {
		hi = opt.MaxSpeakers
	}
	if lo > hi {
		lo = hi
	}
	auto := n - within
	k := clamp(auto, lo, hi)
	if k != auto {
		// The bounds moved the count: honour it exactly, like a hint.
		return firstAppearance(cutExact(unit, merges, k, minSize))
	}
	labels := cut(merges, n, k)
	if folded, large := foldSmall(unit, labels, minSize); large >= lo && large > 0 {
		labels = folded
	}
	return firstAppearance(labels)
}

// cutExact returns exactly k clusters, none of them an outlier when the
// dendrogram allows it: it looks for the finest cut k' >= k with exactly k
// clusters of at least minSize windows and folds the rest into them. When no
// such cut exists it falls back to the plain k-cluster cut.
func cutExact(unit [][]float32, merges []merge, k, minSize int) []int {
	n := len(unit)
	if minSize > 1 {
		for kk := k; kk <= n && kk <= k+32; kk++ {
			labels := cut(merges, n, kk)
			large := countLarge(labels, minSize)
			if large == k {
				folded, _ := foldSmall(unit, labels, minSize)
				return folded
			}
			if large > k {
				break
			}
		}
	}
	return cut(merges, n, k)
}

// linkage builds the average-linkage dendrogram with the nearest-neighbour
// chain algorithm and returns its n-1 merges sorted by distance (stable, so
// ties keep chain order). Average linkage is reducible, so the sorted merges
// are exactly the merges standard greedy AHC would make, in that order.
func linkage(unit [][]float32) []merge {
	n := len(unit)
	d := make([]float32, n*n)
	for i := 0; i < n; i++ {
		for j := i + 1; j < n; j++ {
			v := float32(1 - dot(unit[i], unit[j]))
			d[i*n+j], d[j*n+i] = v, v
		}
	}
	size := make([]int, n)
	active := make([]bool, n)
	for i := range size {
		size[i], active[i] = 1, true
	}
	merges := make([]merge, 0, n-1)
	chain := make([]int, 0, n)
	remaining := n
	for remaining > 1 {
		if len(chain) == 0 {
			for i := 0; i < n; i++ {
				if active[i] {
					chain = append(chain, i)
					break
				}
			}
		}
		var a, b int
		for {
			a = chain[len(chain)-1]
			prev := -1
			if len(chain) > 1 {
				prev = chain[len(chain)-2]
			}
			best, bestD := -1, float32(math.Inf(1))
			if prev >= 0 {
				best, bestD = prev, d[a*n+prev] // ties prefer the chain: guarantees termination
			}
			for x := 0; x < n; x++ {
				if !active[x] || x == a {
					continue
				}
				if v := d[a*n+x]; v < bestD {
					best, bestD = x, v
				}
			}
			b = best
			if b == prev {
				break
			}
			chain = append(chain, b)
		}
		chain = chain[:len(chain)-2]
		merges = append(merges, merge{a: a, b: b, dist: float64(d[a*n+b])})
		// Merge a into b (b keeps its slot); Lance–Williams average update.
		sa, sb := float32(size[a]), float32(size[b])
		for x := 0; x < n; x++ {
			if !active[x] || x == a || x == b {
				continue
			}
			v := (sa*d[a*n+x] + sb*d[b*n+x]) / (sa + sb)
			d[b*n+x], d[x*n+b] = v, v
		}
		size[b] += size[a]
		active[a] = false
		remaining--
	}
	sort.SliceStable(merges, func(i, j int) bool { return merges[i].dist < merges[j].dist })
	return merges
}

// cut applies the first n-k merges (in distance order) and returns per-point
// cluster ids (arbitrary but dense).
func cut(merges []merge, n, k int) []int {
	parent := make([]int, n)
	for i := range parent {
		parent[i] = i
	}
	var find func(int) int
	find = func(x int) int {
		for parent[x] != x {
			parent[x] = parent[parent[x]]
			x = parent[x]
		}
		return x
	}
	for i := 0; i < n-k && i < len(merges); i++ {
		ra, rb := find(merges[i].a), find(merges[i].b)
		if ra != rb {
			parent[ra] = rb
		}
	}
	ids := map[int]int{}
	labels := make([]int, n)
	for i := range labels {
		r := find(i)
		id, ok := ids[r]
		if !ok {
			id = len(ids)
			ids[r] = id
		}
		labels[i] = id
	}
	return labels
}

func countLarge(labels []int, minSize int) int {
	counts := map[int]int{}
	for _, l := range labels {
		counts[l]++
	}
	large := 0
	for _, c := range counts {
		if c >= minSize {
			large++
		}
	}
	return large
}

// foldSmall reassigns every window of a cluster smaller than minSize to the
// large cluster whose centroid it is most similar to. It returns the new
// labels and the number of large clusters; with no large cluster at all the
// labels come back unchanged.
func foldSmall(unit [][]float32, labels []int, minSize int) ([]int, int) {
	counts := map[int]int{}
	for _, l := range labels {
		counts[l]++
	}
	var large []int
	for l, c := range counts {
		if c >= minSize {
			large = append(large, l)
		}
	}
	sort.Ints(large)
	if len(large) == 0 || len(large) == len(counts) {
		return labels, len(large)
	}
	dim := len(unit[0])
	centroids := make(map[int][]float32, len(large))
	for _, l := range large {
		centroids[l] = make([]float32, dim)
	}
	for i, l := range labels {
		if c, ok := centroids[l]; ok {
			for d, v := range unit[i] {
				c[d] += v
			}
		}
	}
	for _, c := range centroids {
		normalizeInPlace(c)
	}
	out := append([]int(nil), labels...)
	for i, l := range labels {
		if counts[l] >= minSize {
			continue
		}
		best, bestSim := large[0], math.Inf(-1)
		for _, cand := range large {
			if s := dot(unit[i], centroids[cand]); s > bestSim {
				best, bestSim = cand, s
			}
		}
		out[i] = best
	}
	return out, len(large)
}

// AttachProbes labels each probe embedding (a short region's voiceprint,
// left out of the clustering) with the speaker whose centroid it is most
// similar to. emb and labels are the clustered windows.
func AttachProbes(emb [][]float32, labels []int, probes [][]float32) []int {
	if len(probes) == 0 || len(emb) == 0 {
		return make([]int, len(probes))
	}
	unit := normalize(emb)
	centroids := map[int][]float32{}
	var ids []int
	for i, l := range labels {
		c, ok := centroids[l]
		if !ok {
			c = make([]float32, len(unit[i]))
			centroids[l] = c
			ids = append(ids, l)
		}
		for d, v := range unit[i] {
			c[d] += v
		}
	}
	for _, c := range centroids {
		normalizeInPlace(c)
	}
	out := make([]int, len(probes))
	for p, e := range normalize(probes) {
		best, bestSim := ids[0], math.Inf(-1)
		for _, l := range ids {
			if s := dot(e, centroids[l]); s > bestSim {
				best, bestSim = l, s
			}
		}
		out[p] = best
	}
	return out
}

// firstAppearance renumbers labels 0..K-1 in order of first occurrence.
func firstAppearance(labels []int) []int {
	ids := map[int]int{}
	out := make([]int, len(labels))
	for i, l := range labels {
		id, ok := ids[l]
		if !ok {
			id = len(ids)
			ids[l] = id
		}
		out[i] = id
	}
	return out
}

func normalize(emb [][]float32) [][]float32 {
	out := make([][]float32, len(emb))
	for i, e := range emb {
		c := append([]float32(nil), e...)
		normalizeInPlace(c)
		out[i] = c
	}
	return out
}

func normalizeInPlace(v []float32) {
	var s float64
	for _, x := range v {
		s += float64(x) * float64(x)
	}
	if s == 0 {
		return
	}
	inv := float32(1 / math.Sqrt(s))
	for i := range v {
		v[i] *= inv
	}
}

func dot(a, b []float32) float64 {
	var s float64
	for i := range a {
		s += float64(a[i]) * float64(b[i])
	}
	return s
}

func clamp(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}
