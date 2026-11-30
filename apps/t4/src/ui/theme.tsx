import React, { createContext, useContext } from "react";
import { Text as InkText, type TextProps } from "ink";

export const palettes = {
  dark: {
    background: "#121416", surface: "#1d2022", selection: "#393022", rule: "#656968",
    ink: "#f0eee7", muted: "#abaea9", accent: "#ffc062", info: "#8ccde4",
    success: "#9ad7ad", warning: "#ffae81", error: "#ff999a",
    diffAdded: "#173325", diffRemoved: "#402329",
    syntax: {
      keyword: "#caa6ff", string: "#f3b694", number: "#bbe2a3", comment: "#99b092",
      name: "#f1e5a0", property: "#9fdaef", addition: "#9ad7ad", deletion: "#ff999a",
    },
  },
  light: {
    background: "#faf8f1", surface: "#f1eee4", selection: "#f3dfb5", rule: "#817966",
    ink: "#252821", muted: "#535b55", accent: "#7c4900", info: "#175f79",
    success: "#25613e", warning: "#863d17", error: "#a12e43",
    diffAdded: "#e0efdc", diffRemoved: "#f8e3e3",
    syntax: {
      keyword: "#6639a6", string: "#a03628", number: "#226348", comment: "#4e6846",
      name: "#705717", property: "#13577d", addition: "#25613e", deletion: "#a12e43",
    },
  },
};
export type Tone = "ink" | "muted" | "accent" | "info" | "success" | "warning" | "error";
export type Theme = keyof typeof palettes;
export const ThemeContext = createContext<Theme>("dark");
export function usePalette() { return palettes[useContext(ThemeContext)]; }

export function Text({ tone, color, dimColor, ...props }: TextProps & { tone?: Tone }) {
  const palette = usePalette();
  return <InkText {...props} color={color ?? palette[tone ?? (dimColor ? "muted" : "ink")]} />;
}
