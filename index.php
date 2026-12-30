<?php
// index.php - Sharink main page when opened through Laragon / Apache
$publicIndex = __DIR__ . '/public/index.html';
if (file_exists($publicIndex)) {
    // All links in the page are relative, so one base tag points them at public/
    echo str_replace('<head>', "<head>\n  <base href=\"public/\">", file_get_contents($publicIndex));
} else {
    echo "<h1>Sharink Server</h1><p>Public directory not found.</p>";
}
