# 一键构建 ZIP；加 -Installer 同时生成可交互 EXE 安装包。
param([switch]$Installer, [string]$IsccPath, [switch]$SkipBuild, [string]$PreviewName)
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'pack-release.ps1') @PSBoundParameters
