/**
 * DigbySpinner — the iconic animated Digby propeller hat loader (matching
 * frontend/components/ui/custom/BrandSpinner.tsx + DigbyLoader.tsx).
 *
 * Uses React Native's native `<Image>` on iOS (lightweight RCTGIFImageDecoder
 * without SDWebImage eager 52-frame RAM preloading) and `expo-image` on
 * Android (native Glide GIF playback), falling back to the static `digbyhat.png`
 * when `animated={false}` or Reduce Motion is enabled.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, Image, Platform, type ImageStyle, type StyleProp } from 'react-native';
import { Image as ExpoImage } from 'expo-image';

export const DIGBY_HAT_SPIN = require('../assets/digbyspin.gif');
export const DIGBY_HAT_STATIC = require('../assets/digbyhat.png');

export interface DigbySpinnerProps {
  /** Square edge in pt (e.g. 18–24 inline/chat, 48–56 full-screen/hero). */
  size?: number;
  /** Play the spinning propeller GIF (default true). Respects Reduce Motion. */
  animated?: boolean;
  /** Add the gentle home-hero float motion (matches web `.dg-float`). */
  float?: boolean;
  /** Accessible label for screen readers; omit when decorative beside status text. */
  label?: string;
  style?: StyleProp<ImageStyle>;
}

function DigbySpinnerInner({
  size = 28,
  animated = true,
  float = false,
  label,
  style,
}: DigbySpinnerProps) {
  const [reduceMotion, setReduceMotion] = useState(false);
  const floatY = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    let mounted = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        if (mounted) setReduceMotion(enabled);
      })
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', (enabled) => {
      setReduceMotion(enabled);
    });
    return () => {
      mounted = false;
      sub.remove();
    };
  }, []);

  useEffect(() => {
    if (!float || reduceMotion) {
      floatY.setValue(0);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(floatY, {
          toValue: -4,
          duration: 1800,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(floatY, {
          toValue: 0,
          duration: 1800,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [float, reduceMotion, floatY]);

  const shouldAnimate = animated && !reduceMotion;
  const source = shouldAnimate ? DIGBY_HAT_SPIN : DIGBY_HAT_STATIC;
  const imgStyle = useMemo<StyleProp<ImageStyle>>(() => [{ width: size, height: size }, style], [size, style]);

  const img =
    Platform.OS === 'android' ? (
      <ExpoImage
        source={source}
        style={imgStyle}
        contentFit="contain"
        autoplay={shouldAnimate}
        cachePolicy="memory"
        transition={0}
        accessibilityLabel={label}
        accessibilityRole={label ? 'image' : undefined}
      />
    ) : (
      <Image
        source={source}
        style={imgStyle}
        resizeMode="contain"
        accessibilityLabel={label}
        accessibilityRole={label ? 'image' : undefined}
      />
    );

  if (float && !reduceMotion) {
    return (
      <Animated.View style={{ transform: [{ translateY: floatY }] }}>
        {img}
      </Animated.View>
    );
  }

  return img;
}

export const DigbySpinner = React.memo(DigbySpinnerInner);
