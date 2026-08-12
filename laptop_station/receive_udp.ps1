# Rover Pi — UDP receive test (Windows)
#
# 1. Start the Pi stream toward this PC (from WSL or Pi):
#      ssh rover-pi '~/stream_video.sh udp 192.168.0.5 5000'
#    (use this PC's LAN/Tailscale IPv4 instead of 192.168.0.5 if different)
#
# 2. Run this script in PowerShell:
#      powershell -ExecutionPolicy Bypass -File receive_udp.ps1
#
# Or open VLC manually: Media → Open Network Stream → udp://@:5000

param(
    [int]$Port = 5000
)

$ErrorActionPreference = "Stop"
$uri = "udp://@:$Port"

function Find-Vlc {
    $candidates = @(
        "$env:ProgramFiles\VideoLAN\VLC\vlc.exe",
        "${env:ProgramFiles(x86)}\VideoLAN\VLC\vlc.exe",
        "$env:LOCALAPPDATA\Programs\VideoLAN\VLC\vlc.exe"
    )
    foreach ($p in $candidates) {
        if (Test-Path $p) { return $p }
    }
    $cmd = Get-Command vlc.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}

function Find-Ffplay {
    $cmd = Get-Command ffplay.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}

Write-Host "Waiting for UDP H.264 on port $Port ..."
Write-Host "Start Pi with:  ./stream_video.sh udp <THIS_PC_IP> $Port"
Write-Host ""

$vlc = Find-Vlc
if ($vlc) {
    Write-Host "Opening VLC: $vlc"
    # Network caching 0 ms for lower latency; may artifact on WiFi loss
    & $vlc --fullscreen --network-caching=0 --demux=h264 $uri
    exit $LASTEXITCODE
}

$ffplay = Find-Ffplay
if ($ffplay) {
    Write-Host "Opening ffplay: $ffplay"
    & $ffplay -fflags nobuffer+discardcorrupt+fastseek+flush_packets `
        -flags low_delay -framedrop -probesize 32 -analyzeduration 0 `
        -sync ext -an -vf setpts=0 -f h264 $uri
    exit $LASTEXITCODE
}

Write-Host @"
No VLC or ffplay found on PATH.

Install one of:
  - VLC: https://www.videolan.org/vlc/
  - ffmpeg (includes ffplay): https://ffmpeg.org/download.html

Then re-run this script, or in VLC:
  Media → Open Network Stream → udp://@:$Port
"@
exit 1
