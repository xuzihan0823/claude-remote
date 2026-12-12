import { Box, Text } from "ink";

import { theme } from "./theme.js";

export function PixelLogo(): React.JSX.Element {
  return (
    <Box flexDirection="column" marginRight={2} flexShrink={0} aria-label="CR">
      <Text color={theme.highlight}>▄▀▀▀ █▀▀▄</Text>
      <Text color={theme.accent}>█    █▀█</Text>
      <Text color={theme.deep}> ▀▀▀ ▀  ▀</Text>
    </Box>
  );
}
