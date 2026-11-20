// SPDX-License-Identifier: Apache-2.0

// Package speakers is Digby's speaker diarization for the parakeet STT server:
// who spoke when, with no hosted dependency and nothing fetched at run time.
//
// Pipeline (all on CPU, inside the server process):
//
//  1. Silero VAD (the server's own pinned model) finds the speech regions.
//  2. Each region is cut into 1.5 s windows every 0.75 s (regions of 1–1.5 s
//     get one window; 0.5–1 s regions get a "probe" that is not clustered
//     but attached to the nearest speaker; anything shorter inherits the
//     speaker of the window nearest in time).
//  3. Every window is embedded by a speaker-embedding model (3D-Speaker
//     CAM++, ONNX, from Kaldi fbank features computed here).
//  4. The embeddings are clustered: average-linkage agglomerative clustering
//     on cosine similarity, stopped at a similarity threshold, or at exactly
//     num_speakers when the caller knows it, within min/max bounds; tiny
//     clusters are folded into their nearest speaker.
//  5. Labelled windows become speaker turns, and every transcript word is
//     given the speaker whose turns overlap it most (AssignWords), so the
//     transcript comes back as segments tagged S1, S2, ….
package speakers

import (
	"context"
	"fmt"
)

// MaxSpeakersLimit is the most speakers a request may ask for.
const MaxSpeakersLimit = 16

// Config tunes the pipeline. DefaultConfig holds the calibrated values.
type Config struct {
	// Threshold: average-linkage cosine similarity at which two clusters are
	// one speaker (see ClusterOptions.Threshold).
	Threshold float64
	// MinClusterSize: clusters with fewer windows are outliers (folded).
	MinClusterSize int
	// MaxSpeakers bounds the automatic count when the request gives none.
	MaxSpeakers int
	// Window, Hop and MinWindow (seconds) shape the analysis windows.
	Window, Hop, MinWindow float64
	// MinProbe: regions between MinProbe and MinWindow seconds are embedded
	// whole and attached to the nearest speaker (not clustered).
	MinProbe float64
	// MaxWindows caps windows per request (the hop grows beyond it).
	MaxWindows int
	// BatchSize is how many windows go through the model per run.
	BatchSize int
	VAD       VADOptions
}

// DefaultConfig: 1.5 s / 0.75 s windows (the 3D-Speaker diarization recipe's
// segmentation), a 0.25 similarity threshold (calibrated on CAM++ windows:
// different voices averaged <= 0.2, one voice 0.4–0.8), outliers under three
// windows (~3 s of speech) folded, at most 8 speakers unless asked, and a
// 2400-window cap (~30 min of speech at the default hop).
func DefaultConfig() Config {
	return Config{
		Threshold:      0.25,
		MinClusterSize: 3,
		MaxSpeakers:    8,
		Window:         1.5,
		Hop:            0.75,
		MinWindow:      1.0,
		MinProbe:       0.5,
		MaxWindows:     2400,
		BatchSize:      16,
		VAD: VADOptions{
			OnThreshold:  0.5,
			OffThreshold: 0.35,
			MinSilence:   0.3,
			MinSpeech:    0.25,
			Pad:          0.05,
		},
	}
}

// Options are the per-request hints. Zero means "not given".
type Options struct {
	NumSpeakers int
	MinSpeakers int
	MaxSpeakers int
}

// Validate rejects hints outside 0..MaxSpeakersLimit and min > max.
func (o Options) Validate() error {
	for _, v := range []struct {
		name string
		val  int
	}{{"num_speakers", o.NumSpeakers}, {"min_speakers", o.MinSpeakers}, {"max_speakers", o.MaxSpeakers}} {
		if v.val < 0 || v.val > MaxSpeakersLimit {
			return fmt.Errorf("%s must be between 1 and %d", v.name, MaxSpeakersLimit)
		}
	}
	if o.MinSpeakers > 0 && o.MaxSpeakers > 0 && o.MinSpeakers > o.MaxSpeakers {
		return fmt.Errorf("min_speakers (%d) is greater than max_speakers (%d)", o.MinSpeakers, o.MaxSpeakers)
	}
	return nil
}

// VAD yields per-frame speech probabilities.
type VAD interface {
	Probabilities(samples []float32) ([]float32, error)
	FrameSeconds() float64
	Close()
}

// Embedder turns equal-length windows of 16 kHz samples into voiceprints.
type Embedder interface {
	Embed(windows [][]float32) ([][]float32, error)
	Close()
}

// Diarizer runs the pipeline. Safe for concurrent use; at most `workers`
// requests embed at once.
type Diarizer struct {
	cfg   Config
	vad   VAD
	emb   Embedder
	sem   chan struct{}
	model string
}

// New loads the speaker embedding model and the Silero VAD model (a missing
// VAD file degrades to an energy detector). The ONNX Runtime environment must
// already be initialised.
func New(embeddingModel, vadModel string, cfg Config, workers int) (*Diarizer, error) {
	emb, err := newONNXEmbedder(embeddingModel)
	if err != nil {
		return nil, err
	}
	var vad VAD = energyVAD{}
	if vadModel != "" && fileExists(vadModel) {
		v, err := newSileroVAD(vadModel)
		if err != nil {
			emb.Close()
			return nil, err
		}
		vad = v
	}
	d := NewWith(vad, emb, cfg, workers)
	d.model = emb.Name()
	return d, nil
}

// NewWith builds a Diarizer from parts (tests use fakes).
func NewWith(vad VAD, emb Embedder, cfg Config, workers int) *Diarizer {
	if workers < 1 {
		workers = 1
	}
	if cfg.BatchSize < 1 {
		cfg.BatchSize = 1
	}
	return &Diarizer{cfg: cfg, vad: vad, emb: emb, sem: make(chan struct{}, workers)}
}

// Model names the embedding model (for the capabilities answer).
func (d *Diarizer) Model() string { return d.model }

// Config returns the configuration in use.
func (d *Diarizer) Config() Config { return d.cfg }

// Diarize returns speaker turns for 16 kHz mono samples, in time order, with
// speakers numbered 0..K-1 by first appearance.
func (d *Diarizer) Diarize(ctx context.Context, samples []float32, opt Options) ([]Turn, error) {
	if err := opt.Validate(); err != nil {
		return nil, err
	}
	select {
	case d.sem <- struct{}{}:
		defer func() { <-d.sem }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	duration := float64(len(samples)) / sampleRate
	probs, err := d.vad.Probabilities(samples)
	if err != nil {
		return nil, err
	}
	regions := RegionsFromProbs(probs, d.vad.FrameSeconds(), duration, d.cfg.VAD)
	wins := PlanWindows(regions, d.cfg.Window, d.cfg.Hop, d.cfg.MinWindow, d.cfg.MaxWindows)
	probes := PlanProbes(regions, d.cfg.MinProbe, d.cfg.MinWindow)
	if len(wins) == 0 {
		// Only short utterances: they are all we have to cluster.
		wins, probes = probes, nil
	}
	if len(wins) == 0 {
		// Too little speech for a voiceprint: everything is one speaker.
		turns := make([]Turn, 0, len(regions))
		for _, r := range regions {
			turns = append(turns, Turn{r.Start, r.End, 0})
		}
		return turns, nil
	}

	all := append(append([]Window(nil), wins...), probes...)
	embs, err := d.embedWindows(ctx, samples, all)
	if err != nil {
		return nil, err
	}
	labels := Cluster(embs[:len(wins)], d.clusterOptions(opt))
	labels = append(labels, AttachProbes(embs[:len(wins)], labels, embs[len(wins):])...)
	return NormalizeTurns(TurnsFromWindows(regions, all, labels)), nil
}

// clusterOptions merges the request hints with the configured defaults. A
// min_speakers above the default ceiling lifts the ceiling to the hard limit
// instead of being silently capped.
func (d *Diarizer) clusterOptions(opt Options) ClusterOptions {
	maxSpk := opt.MaxSpeakers
	if maxSpk == 0 {
		maxSpk = d.cfg.MaxSpeakers
		if opt.MinSpeakers > maxSpk {
			maxSpk = MaxSpeakersLimit
		}
	}
	return ClusterOptions{
		Threshold:      d.cfg.Threshold,
		NumSpeakers:    opt.NumSpeakers,
		MinSpeakers:    opt.MinSpeakers,
		MaxSpeakers:    maxSpk,
		MinClusterSize: d.cfg.MinClusterSize,
	}
}

// embedWindows embeds every window, batching windows of equal length.
func (d *Diarizer) embedWindows(ctx context.Context, samples []float32, wins []Window) ([][]float32, error) {
	embs := make([][]float32, len(wins))
	byLen := map[int][]int{}
	var lengths []int
	clips := make([][]float32, len(wins))
	for i, w := range wins {
		a := int(w.Start * sampleRate)
		b := int(w.End * sampleRate)
		if a < 0 {
			a = 0
		}
		if b > len(samples) {
			b = len(samples)
		}
		clips[i] = samples[a:b]
		n := len(clips[i])
		if _, ok := byLen[n]; !ok {
			lengths = append(lengths, n)
		}
		byLen[n] = append(byLen[n], i)
	}
	for _, n := range lengths {
		idx := byLen[n]
		for start := 0; start < len(idx); start += d.cfg.BatchSize {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			end := start + d.cfg.BatchSize
			if end > len(idx) {
				end = len(idx)
			}
			batch := make([][]float32, 0, end-start)
			for _, i := range idx[start:end] {
				batch = append(batch, clips[i])
			}
			out, err := d.emb.Embed(batch)
			if err != nil {
				return nil, err
			}
			if len(out) != len(batch) {
				return nil, fmt.Errorf("speaker model returned %d embeddings for %d windows", len(out), len(batch))
			}
			for k, i := range idx[start:end] {
				embs[i] = out[k]
			}
		}
	}
	return embs, nil
}

// Close releases the models.
func (d *Diarizer) Close() {
	if d.emb != nil {
		d.emb.Close()
	}
	if d.vad != nil {
		d.vad.Close()
	}
}
