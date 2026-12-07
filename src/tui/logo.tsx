import { Box, Text } from "ink";
import { LOGO_ROWS } from "./logo-grid";
import { getThemeColors, type Theme } from "./theme";

/**
 * F6 (#846): the 5-row lockup for Ink screens. The timeline empty state draws the same
 * rows as plain text; this component adds the `accent` tint for the screens F9/F10 add.
 */
export function Logo({ theme }: { readonly theme: Theme }) {
  const colors = getThemeColors(theme);
  return (
    <Box flexDirection="column">
      {LOGO_ROWS.map((row, index) => (
        <Text key={index} color={colors.accent}>{row.trimEnd()}</Text>
      ))}
    </Box>
  );
}
