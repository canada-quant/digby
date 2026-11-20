// SPDX-License-Identifier: Apache-2.0

package speakers

import (
	"math"
	"testing"
)

// testTone is a deterministic 0.5 s signal: four steady partials plus a chirp
// (so frames differ), reproduced exactly by the generator of the reference
// values below.
func testTone() []float32 {
	const n = 8000
	x := make([]float32, n)
	for i := 0; i < n; i++ {
		t := float64(i) / 16000
		x[i] = float32(0.3*math.Sin(2*math.Pi*220*t) +
			0.2*math.Sin(2*math.Pi*1330*t+0.5) +
			0.1*math.Sin(2*math.Pi*3100*t+1.0) +
			0.05*math.Sin(2*math.Pi*5200*t) +
			0.08*math.Sin(2*math.Pi*(300*t+3000*t*t)))
	}
	return x
}

// Reference frames from kaldi-native-fbank 1.23.3 (the extractor sherpa-onnx
// feeds these models with), FbankOptions defaults + dither=0 + num_bins=80,
// on testTone(). The last five bins sit above the tone's highest partial and
// read log(FLT_EPSILON) = -15.9424: the floor is pinned too.
var kaldiReference = map[int][]float32{
	0:  {-5.7246, -8.5921, -7.0861, -5.2797, -3.6977, -0.4252, 1.1222, 2.0172, 1.3055, -1.7006, -1.7967, -0.6351, 0.2503, -0.2850, -1.9401, -3.8645, -5.8073, -7.9082, -9.3289, -10.6814, -12.4773, -14.7548, -14.5321, -13.4347, -11.4294, -10.9621, -10.9353, -8.7177, -8.6681, -6.5590, -4.7921, 0.0344, 4.2483, 4.9124, 1.8495, -4.0234, -6.4629, -7.9229, -9.5026, -10.1172, -11.5102, -11.6879, -12.9735, -12.8943, -13.6394, -13.2487, -12.7723, -12.2892, -11.0835, -9.7734, -8.2236, -5.7388, 2.2445, 5.4062, 3.3565, -5.5533, -8.3464, -10.0884, -11.3664, -12.3560, -13.0102, -13.3672, -13.2379, -12.5599, -11.2657, -9.0400, -4.7756, 4.5060, 3.9966, -6.2341, -10.0994, -12.1499, -13.5067, -14.7617, -15.6270, -15.9424, -15.9424, -15.9424, -15.9424, -15.9424},
	13: {-6.4154, -9.0985, -7.0380, -5.3397, -3.7395, -0.4265, 1.1251, 2.0279, 1.2629, -2.0040, -4.1807, -6.4627, -9.6913, -9.4833, -9.5191, -10.6476, -12.7879, -12.2176, -12.1208, -13.5154, -12.5858, -12.2092, -13.0046, -10.7229, -10.2247, -8.7940, -6.7408, -4.1544, -0.5105, 2.0757, 2.6581, 1.3755, 4.2428, 4.9157, 1.8402, -4.0258, -6.5906, -7.9674, -9.7041, -10.2092, -11.7051, -11.8733, -13.0109, -13.1797, -13.5747, -13.2586, -12.7979, -12.2224, -11.0567, -9.7676, -8.2200, -5.7378, 2.2444, 5.4062, 3.3565, -5.5555, -8.3545, -10.1060, -11.3965, -12.4001, -13.0650, -13.4224, -13.2794, -12.5825, -11.2749, -9.0422, -4.7757, 4.5060, 3.9966, -6.2342, -10.1008, -12.1524, -13.5134, -14.7715, -15.6429, -15.9424, -15.9424, -15.9424, -15.9424, -15.9424},
	47: {-7.2185, -10.2756, -7.1921, -5.3148, -3.7180, -0.4272, 1.1236, 2.0283, 1.2633, -2.0070, -4.1893, -6.4757, -9.7063, -9.5076, -9.4938, -10.5319, -12.6992, -12.0652, -11.4685, -12.5148, -13.5190, -11.6608, -11.8389, -12.5804, -10.8098, -10.4777, -10.7613, -8.6066, -8.5862, -6.5426, -4.7822, 0.0346, 4.2483, 4.9124, 1.8494, -4.0266, -6.4661, -7.9408, -9.5174, -10.1600, -11.5532, -11.7526, -13.0727, -12.9312, -13.6490, -13.2533, -12.6928, -12.1833, -11.1740, -9.9351, -8.4390, -6.0434, 2.1494, 5.6734, 5.1650, 2.2510, -4.4106, -8.0019, -9.9105, -11.2406, -12.1757, -12.8107, -12.9585, -12.4655, -11.2441, -9.0371, -4.7755, 4.5060, 3.9966, -6.2340, -10.0983, -12.1462, -13.4980, -14.7418, -15.5895, -15.9424, -15.9424, -15.9424, -15.9424, -15.9424},
}

func TestFbankMatchesKaldiNativeFbank(t *testing.T) {
	feats := Fbank(testTone(), 1)
	if len(feats) != 48 {
		t.Fatalf("frames = %d, want 48 (snip_edges: 1 + (8000-400)/160)", len(feats))
	}
	for idx, want := range kaldiReference {
		got := feats[idx]
		if len(got) != numMelBins {
			t.Fatalf("frame %d has %d bins, want %d", idx, len(got), numMelBins)
		}
		for b := range want {
			if d := math.Abs(float64(got[b] - want[b])); d > 2e-3 {
				t.Errorf("frame %d bin %d = %.4f, want %.4f (|d| = %.5f)", idx, b, got[b], want[b], d)
			}
		}
	}
}

func TestFbankScaleAndShortInput(t *testing.T) {
	if got := Fbank(make([]float32, 399), 1); len(got) != 0 {
		t.Fatalf("399 samples gave %d frames, want 0", len(got))
	}
	if NumFrames(400) != 1 || NumFrames(559) != 1 || NumFrames(560) != 2 {
		t.Fatalf("NumFrames framing is not Kaldi's snip_edges framing")
	}
	// Scaling the samples by s adds log(s^2) to every bin (power spectrum),
	// except where the energy floor binds.
	tone := testTone()
	a := Fbank(tone, 1)
	b := Fbank(tone, 32768)
	shift := float32(2 * math.Log(32768))
	for b0 := 0; b0 < 70; b0++ {
		if d := math.Abs(float64(b[5][b0] - a[5][b0] - shift)); d > 1e-3 {
			t.Fatalf("bin %d: scaled - unscaled = %.4f, want %.4f", b0, b[5][b0]-a[5][b0], shift)
		}
	}
}

func TestSubtractMean(t *testing.T) {
	feats := [][]float32{{1, 10}, {3, 20}, {5, 30}}
	SubtractMean(feats)
	want := [][]float32{{-2, -10}, {0, 0}, {2, 10}}
	for i := range want {
		for d := range want[i] {
			if feats[i][d] != want[i][d] {
				t.Fatalf("feats = %v, want %v", feats, want)
			}
		}
	}
	SubtractMean(nil) // no panic on empty input
}

func TestFFTMatchesNaiveDFT(t *testing.T) {
	const n = 16
	re := make([]float64, n)
	im := make([]float64, n)
	in := make([]float64, n)
	for i := range in {
		in[i] = math.Sin(float64(i)*0.7) + 0.3*float64(i%3)
		re[i] = in[i]
	}
	fft(re, im)
	for k := 0; k < n; k++ {
		var wr, wi float64
		for j := 0; j < n; j++ {
			a := -2 * math.Pi * float64(k*j) / n
			wr += in[j] * math.Cos(a)
			wi += in[j] * math.Sin(a)
		}
		if math.Abs(wr-re[k]) > 1e-9 || math.Abs(wi-im[k]) > 1e-9 {
			t.Fatalf("bin %d = (%g, %g), want (%g, %g)", k, re[k], im[k], wr, wi)
		}
	}
}
