import React, { useId, useState } from "react";
import { Text, View } from "react-native";
import Svg, { Circle, Defs, Line, LinearGradient, Path, Stop } from "react-native-svg";

import { makeStyles, spacing, useTheme } from "@/src/theme";

export function LineChart({
  data,
  color,
  min,
  max,
  height = 128,
  testID,
}: {
  data: number[];
  color: string;
  min?: number;
  max?: number;
  height?: number;
  testID?: string;
}) {
  const s = useStyles();
  const { colors } = useTheme();
  const gradId = useId().replace(/:/g, "_");
  const [measuredWidth, setMeasuredWidth] = useState(0);

  const valid = data
    .map((value, idx) => ({ value, idx }))
    .filter((pt) => Number.isFinite(pt.value));

  if (valid.length === 0) {
    return (
      <View testID={testID} style={[s.empty, { height }]}>
        <Text style={s.emptyText}>Collecting readings for trend…</Text>
      </View>
    );
  }

  const vbW = measuredWidth > 0 ? measuredWidth : 340;
  const values = valid.map((v) => v.value);
  let lo = Math.min(...values, ...(min !== undefined ? [min] : []));
  let hi = Math.max(...values, ...(max !== undefined ? [max] : []));
  if (hi - lo < 4) {
    lo -= 2;
    hi += 2;
  } else {
    const pad = (hi - lo) * 0.1;
    lo -= pad;
    hi += pad;
  }

  const padX = 8;
  const padY = 12;
  const chartW = Math.max(vbW - padX * 2, 10);
  const chartH = Math.max(height - padY * 2, 10);

  const toX = (i: number) =>
    padX + (data.length <= 1 ? chartW / 2 : (i / (data.length - 1)) * chartW);
  const toY = (v: number) =>
    padY + chartH - ((v - lo) / (hi - lo || 1)) * chartH;

  const points = valid.map((pt) => ({ x: toX(pt.idx), y: toY(pt.value) }));
  const linePath =
    points.length >= 2
      ? points
          .map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`)
          .join(" ")
      : `M${padX},${points[0].y.toFixed(1)} L${(vbW - padX).toFixed(1)},${points[0].y.toFixed(1)}`;
  const areaPath =
    points.length >= 2
      ? `${linePath} L${points[points.length - 1].x.toFixed(1)},${(padY + chartH).toFixed(1)} L${points[0].x.toFixed(1)},${(padY + chartH).toFixed(1)} Z`
      : "";
  const last = points[points.length - 1];

  return (
    <View
      testID={testID}
      style={[s.wrap, { height }]}
      onLayout={(e) => {
        const w = e.nativeEvent.layout.width;
        if (w > 0 && Math.abs(w - measuredWidth) > 1) {
          setMeasuredWidth(w);
        }
      }}
    >
      <Svg width="100%" height={height} viewBox={`0 0 ${vbW} ${height}`}>
        <Defs>
          <LinearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0%" stopColor={color} stopOpacity={0.22} />
            <Stop offset="100%" stopColor={color} stopOpacity={0.01} />
          </LinearGradient>
        </Defs>
        {max !== undefined && (
          <Line
            x1={padX}
            x2={vbW - padX}
            y1={toY(max)}
            y2={toY(max)}
            stroke={colors.error}
            strokeOpacity={0.35}
            strokeDasharray="4 4"
            strokeWidth={1}
          />
        )}
        {min !== undefined && (
          <Line
            x1={padX}
            x2={vbW - padX}
            y1={toY(min)}
            y2={toY(min)}
            stroke={colors.warning}
            strokeOpacity={0.35}
            strokeDasharray="4 4"
            strokeWidth={1}
          />
        )}
        {!!areaPath && <Path d={areaPath} fill={`url(#${gradId})`} />}
        <Path
          d={linePath}
          fill="none"
          stroke={color}
          strokeWidth={2.5}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <Circle cx={last.x} cy={last.y} r={4.5} fill={color} />
      </Svg>
    </View>
  );
}

const useStyles = makeStyles((c) => ({
  wrap: {
    width: "100%",
    marginTop: spacing.xs,
    overflow: "hidden",
  },
  empty: {
    width: "100%",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 10,
    backgroundColor: c.surfaceTertiary,
    marginTop: spacing.xs,
  },
  emptyText: {
    fontSize: 12,
    color: c.muted,
  },
}));
