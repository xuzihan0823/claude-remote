package main

import "regexp"

var (
	urlPattern     = regexp.MustCompile(`(?i)\bhttps?://[^\s"'<>\\]+`)
	keyPattern     = regexp.MustCompile(`\btskey(?:-[a-z]+)?-[A-Za-z0-9_-]+`)
	accountPattern = regexp.MustCompile(`[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+`)
	controlPattern = regexp.MustCompile(`[\x00-\x1f\x7f]+`)
)

// Sanitize prepares one diagnostic line for stderr. Auth URLs, account
// identifiers and auth keys never reach the log, and control characters cannot
// forge extra log lines.
func Sanitize(message string) string {
	message = urlPattern.ReplaceAllString(message, "<redacted-url>")
	message = keyPattern.ReplaceAllString(message, "<redacted-key>")
	message = accountPattern.ReplaceAllString(message, "<redacted-account>")
	return controlPattern.ReplaceAllString(message, " ")
}
