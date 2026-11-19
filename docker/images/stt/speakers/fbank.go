// SPDX-License-Identifier: Apache-2.0

package speakers

import "math"

// Kaldi-compatible log-mel filterbank, the input every sherpa-onnx speaker
// embedding model (3D-Speaker CAM++/ERes2Net, WeSpeaker) was trained on. The
// constants are Kaldi's defaults, which kaldi-native-fbank (what sherpa-onnx
// uses) and torchaudio.compliance.kaldi.fbank also default to: 25 ms frames
// every 10 ms, snip_edges, DC removal, pre-emphasis 0.97, Povey window, a
// 512-point FFT, power spectrum, 80 triangular mel bins from 20 Hz to Nyquist,
// natural log floored at FLT_EPSILON. Dither is 0 so the output is
// deterministic (fbank_test.go pins it against kaldi-native-fbank).
const (
	sampleRate     = 16000
	frameLength    = 400 // 25 ms
	frameShift     = 160 // 10 ms
	fftSize        = 512 // frameLength rounded up to a power of two
	numMelBins     = 80
	melLowFreq     = 20.0
	preemphCoeff   = 0.97
	logEnergyFloor = 1.1920928955078125e-07 // FLT_EPSILON
)

// melBank is one triangular filter: weights for FFT bins [first, first+len(w)).
type melBank struct {
	first   int
	weights []float64
}

var (
	melBanks    = buildMelBanks()
	poveyWindow = buildPoveyWindow()
)

func melScale(hz float64) float64 { return 1127.0 * math.Log(1.0+hz/700.0) }

// buildMelBanks mirrors kaldi::MelBanks for the parameters above (no VTLN,
// not HTK mode): bins are equally spaced on the mel scale and evaluated at
// FFT bins 0..fftSize/2-1 (Kaldi never weights the Nyquist bin).
func buildMelBanks() []melBank {
	const numFFTBins = fftSize / 2
	binWidth := float64(sampleRate) / float64(fftSize)
	melLow := melScale(melLowFreq)
	melHigh := melScale(float64(sampleRate) / 2)
	delta := (melHigh - melLow) / float64(numMelBins+1)
	banks := make([]melBank, numMelBins)
	for b := 0; b < numMelBins; b++ {
		left := melLow + float64(b)*delta
		center := melLow + float64(b+1)*delta
		right := melLow + float64(b+2)*delta
		first, last := -1, -1
		w := make([]float64, numFFTBins)
		for i := 0; i < numFFTBins; i++ {
			mel := melScale(binWidth * float64(i))
			if mel > left && mel < right {
				if mel <= center {
					w[i] = (mel - left) / (center - left)
				} else {
					w[i] = (right - mel) / (right - center)
				}
				if first < 0 {
					first = i
				}
				last = i
			}
		}
		if first < 0 {
			banks[b] = melBank{}
			continue
		}
		banks[b] = melBank{first: first, weights: append([]float64(nil), w[first:last+1]...)}
	}
	return banks
}

func buildPoveyWindow() []float64 {
	w := make([]float64, frameLength)
	a := 2 * math.Pi / float64(frameLength-1)
	for i := range w {
		w[i] = math.Pow(0.5-0.5*math.Cos(a*float64(i)), 0.85)
	}
	return w
}

// NumFrames is how many fbank frames Fbank returns for n samples (snip_edges).
func NumFrames(n int) int {
	if n < frameLength {
		return 0
	}
	return 1 + (n-frameLength)/frameShift
}

// Fbank computes 80-dim Kaldi log-mel features for 16 kHz mono samples. scale
// multiplies the samples first: 1 for models that expect [-1, 1] audio
// (sherpa-onnx metadata normalize_samples=1, e.g. 3D-Speaker), 32768 for models
// trained on int16-range audio (normalize_samples=0, e.g. WeSpeaker).
func Fbank(samples []float32, scale float32) [][]float32 {
	n := NumFrames(len(samples))
	out := make([][]float32, n)
	frame := make([]float64, fftSize)
	re := make([]float64, fftSize)
	im := make([]float64, fftSize)
	power := make([]float64, fftSize/2+1)
	for f := 0; f < n; f++ {
		off := f * frameShift
		mean := 0.0
		for i := 0; i < frameLength; i++ {
			frame[i] = float64(samples[off+i] * scale)
			mean += frame[i]
		}
		mean /= frameLength
		for i := 0; i < frameLength; i++ {
			frame[i] -= mean
		}
		for i := frameLength - 1; i > 0; i-- {
			frame[i] -= preemphCoeff * frame[i-1]
		}
		frame[0] -= preemphCoeff * frame[0]
		for i := 0; i < fftSize; i++ {
			if i < frameLength {
				re[i] = frame[i] * poveyWindow[i]
			} else {
				re[i] = 0
			}
			im[i] = 0
		}
		fft(re, im)
		for i := range power {
			power[i] = re[i]*re[i] + im[i]*im[i]
		}
		row := make([]float32, numMelBins)
		for b, bank := range melBanks {
			e := 0.0
			for k, wt := range bank.weights {
				e += wt * power[bank.first+k]
			}
			if e < logEnergyFloor {
				e = logEnergyFloor
			}
			row[b] = float32(math.Log(e))
		}
		out[f] = row
	}
	return out
}

// SubtractMean removes the per-dimension mean over frames in place (the
// "global-mean" feature normalisation the 3D-Speaker models declare, and the
// CMN WeSpeaker applies).
func SubtractMean(feats [][]float32) {
	if len(feats) == 0 {
		return
	}
	dim := len(feats[0])
	mean := make([]float64, dim)
	for _, row := range feats {
		for d, v := range row {
			mean[d] += float64(v)
		}
	}
	for d := range mean {
		mean[d] /= float64(len(feats))
	}
	for _, row := range feats {
		for d := range row {
			row[d] -= float32(mean[d])
		}
	}
}

// fft is an in-place iterative radix-2 complex FFT; len(re) must be a power of two.
func fft(re, im []float64) {
	n := len(re)
	for i, j := 1, 0; i < n; i++ {
		bit := n >> 1
		for ; j&bit != 0; bit >>= 1 {
			j ^= bit
		}
		j |= bit
		if i < j {
			re[i], re[j] = re[j], re[i]
			im[i], im[j] = im[j], im[i]
		}
	}
	for size := 2; size <= n; size <<= 1 {
		half := size >> 1
		ang := -2 * math.Pi / float64(size)
		wr, wi := math.Cos(ang), math.Sin(ang)
		for start := 0; start < n; start += size {
			cr, ci := 1.0, 0.0
			for k := 0; k < half; k++ {
				a, b := start+k, start+k+half
				tr := re[b]*cr - im[b]*ci
				ti := re[b]*ci + im[b]*cr
				re[b], im[b] = re[a]-tr, im[a]-ti
				re[a], im[a] = re[a]+tr, im[a]+ti
				cr, ci = cr*wr-ci*wi, cr*wi+ci*wr
			}
		}
	}
}
