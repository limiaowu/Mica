param(
    [int]$ParentId,
    [long]$ParentStartTicks,
    [string]$Installer,
    [string]$ExpectedHash,
    [string]$InstallDirectory,
    [string]$ReadyFile
)
$ErrorActionPreference = 'Stop'
try {
    $parent = Get-Process -Id $ParentId -ErrorAction SilentlyContinue
    # Acknowledge successful script startup before the host closes its window.
    [IO.File]::WriteAllText($ReadyFile, 'ready')
    if ($parent -and $parent.StartTime.ToUniversalTime().Ticks -eq $ParentStartTicks) {
        if (-not $parent.WaitForExit(120000)) { throw 'Mica did not exit. Update cancelled.' }
    }
    if ((Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash -ne $ExpectedHash) {
        throw 'Installer checksum mismatch. Update cancelled.'
    }
    if ($InstallDirectory.Contains('"')) { throw 'Invalid installation directory.' }
    # The host already confirmed the update and saved documents. Show progress only.
    # Keep errors visible, allow cancellation, and never force-close Mica or reboot Windows.
    $installLog = Join-Path $PSScriptRoot 'last-install.log'
    $setup = Start-Process -FilePath $Installer -ArgumentList @('/SILENT', '/SP-', '/NORESTART', '/NOCLOSEAPPLICATIONS', ('/LOG="' + $installLog + '"'), ('/DIR="' + $InstallDirectory + '"')) -PassThru -Wait
    if ($setup.ExitCode -ne 0) { throw ('Installer exited with code ' + $setup.ExitCode) }
    # Only remove the package after a successful install. Failed updates remain retryable.
    try { Remove-Item -LiteralPath $Installer -ErrorAction Stop }
    catch { $_ | Out-File -LiteralPath (Join-Path $PSScriptRoot 'last-update-cleanup-error.txt') -Encoding utf8 }
    Start-Process -FilePath (Join-Path $InstallDirectory 'Mica.exe') -WorkingDirectory $InstallDirectory
} catch {
    $_ | Out-File -LiteralPath (Join-Path $PSScriptRoot 'last-update-error.txt') -Encoding utf8
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.MessageBox]::Show('Update was not completed. You can reopen Mica and retry. Details: ' + $_.Exception.Message, 'Mica update') | Out-Null
}
