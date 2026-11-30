import React, { useEffect, useRef } from "react";
import { Animated, Text, type StyleProp, type TextStyle } from "react-native";

interface ShimmerTextProps {
  children: string;
  active: boolean;
  style?: StyleProp<TextStyle>;
  numberOfLines?: number;
}

/** 运行中工作行标题的柔和呼吸微光，Web / iOS / Android 一致。 */
export function ShimmerText({ children, active, style, numberOfLines = 1 }: ShimmerTextProps) {
  const opacity = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    if (!active) {
      opacity.setValue(1);
      return;
    }
    const animation = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, {
          toValue: 0.45,
          duration: 850,
          useNativeDriver: false,
        }),
        Animated.timing(opacity, {
          toValue: 0.96,
          duration: 850,
          useNativeDriver: false,
        }),
      ]),
    );
    animation.start();
    return () => {
      animation.stop();
      opacity.setValue(1);
    };
  }, [active, opacity]);

  if (!active) {
    return (
      <Text numberOfLines={numberOfLines} style={style}>
        {children}
      </Text>
    );
  }

  return (
    <Animated.Text numberOfLines={numberOfLines} style={[style, { opacity }]}>
      {children}
    </Animated.Text>
  );
}
