; 由 pack.ps1 传入同一次自包含构建目录和统一版本号。用户数据不在安装目录内。
#ifndef AppVersion
  #error AppVersion is required
#endif
#ifndef SourceDir
  #error SourceDir is required
#endif
#ifndef OutputDir
  #error OutputDir is required
#endif
#ifndef Bootstrapper
  #error Bootstrapper is required
#endif

[Setup]
AppId={{71981F32-4AD7-4D67-A421-229E7585D163}
AppName=Mica
UninstallDisplayName=Mica
AppVersion={#AppVersion}
AppPublisher=limiaowu
AppPublisherURL=https://github.com/limiaowu/Mica
AppSupportURL=https://github.com/limiaowu/Mica/issues
AppUpdatesURL=https://github.com/limiaowu/Mica/releases
DefaultDirName={localappdata}\Programs\Mica
DefaultGroupName=Mica
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
DisableDirPage=no
DisableProgramGroupPage=no
AllowNoIcons=yes
WizardStyle=modern
OutputDir={#OutputDir}
OutputBaseFilename=Mica-Setup-{#AppVersion}-x64
SetupIconFile={#SourceDir}\Assets\mica.ico
UninstallDisplayIcon={app}\Mica.exe
Compression=lzma2
SolidCompression=yes
ChangesAssociations=yes
AppMutex=Local\Mica.Running
CloseApplications=no
RestartApplications=no
UsePreviousTasks=yes
; 语言框早于 InitializeWizard；自动沿用上次/系统语言，不能靠 ShouldSkipPage 隐藏。
ShowLanguageDialog=no
UsePreviousLanguage=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "chinesesimplified"; MessagesFile: "{#SourcePath}\ChineseSimplified.isl"

[CustomMessages]
english.Associate=Register Markdown Open with (does not change your default app)
english.FileMenu=Add Open with Mica to Markdown context menus
english.FolderMenu=Add Open folder in Mica to folder and background context menus
english.NewMarkdown=Add New Markdown document (also registers Open with)
english.Launch=Launch Mica
english.UpgradeReady=Mica is already installed. Setup will keep the existing folder and options, then start Mica automatically.
chinesesimplified.Associate=注册 Markdown 打开方式（不修改当前默认应用）
chinesesimplified.FileMenu=文件右键添加“使用 Mica 打开”
chinesesimplified.FolderMenu=文件夹及空白处右键添加“在 Mica 中打开”
chinesesimplified.NewMarkdown=添加“新建 Markdown 文档”（同时注册打开方式）
chinesesimplified.Launch=启动 Mica
chinesesimplified.UpgradeReady=将更新现有 Mica，保留安装目录与选项，完成后自动启动。

[Tasks]
Name: associate; Description: "{cm:Associate}"
Name: filemenu; Description: "{cm:FileMenu}"
Name: foldermenu; Description: "{cm:FolderMenu}"
Name: newmd; Description: "{cm:NewMarkdown}"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Bootstrapper}"; DestName: "MicrosoftEdgeWebview2Setup.exe"; Flags: dontcopy

[Icons]
Name: "{group}\Mica"; Filename: "{app}\Mica.exe"; WorkingDir: "{app}"
; 已有链接整项跳过，不能先删除再创建，否则会重置用户摆放的桌面图标位置。
Name: "{userdesktop}\Mica"; Filename: "{app}\Mica.exe"; WorkingDir: "{app}"; Check: not FileExists(ExpandConstant('{userdesktop}\Mica.lnk'))

[Registry]
Root: HKCU; Subkey: "Software\Mica\Installation"; ValueType: string; ValueName: "Path"; ValueData: "{app}"; Flags: uninsdeletekey

[Run]
Filename: "{app}\Mica.exe"; Description: "{cm:Launch}"; Flags: nowait postinstall skipifsilent; Check: IsFirstInstallation
Filename: "{app}\Mica.exe"; Flags: nowait skipifsilent; Check: IsUpgradeInstallation

[UninstallRun]
Filename: "{app}\Mica.exe"; Parameters: "--unregister-shell"; Flags: runhidden waituntilterminated; RunOnceId: "RemoveShellIntegration"

[Code]
var UpgradeInstallation, UpgradeStartPosted: Boolean;

function IsFirstInstallation(): Boolean;
begin
  Result := not UpgradeInstallation;
end;

function IsUpgradeInstallation(): Boolean;
begin
  Result := UpgradeInstallation;
end;

procedure InitializeWizard();
var Options, PreviousPath: String;
begin
  { 直接运行 EXE 也识别已有安装，不依赖应用内助手传入 /SILENT。 }
  UpgradeInstallation := RegQueryStringValue(HKCU, 'Software\Mica\Installation', 'Path', PreviousPath)
    and (PreviousPath <> '') and FileExists(AddBackslash(PreviousPath) + 'Mica.exe');
  if UpgradeInstallation then begin
    WizardForm.DirEdit.Text := PreviousPath;
    WizardForm.ReadyLabel.Caption := CustomMessage('UpgradeReady');
  end;
  { 初始化即恢复选项，静默升级不会进入任务页面，不能依赖 CurPageChanged。 }
  if RegQueryStringValue(HKCU, 'Software\Mica\Installation', 'ShellOptions', Options) then begin
    { 桌面快捷方式改为固定创建；旧状态只用于其余可选系统集成项。 }
    StringChangeEx(Options, 'desktopicon', '', True);
    WizardSelectTasks('!associate,!filemenu,!foldermenu,!newmd,' + Options);
  end;
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  { 已有安装跳过配置与完成页；进度、取消和错误提示继续由安装器处理。 }
  Result := UpgradeInstallation and ((PageID = wpWelcome) or (PageID = wpSelectDir)
    or (PageID = wpSelectProgramGroup) or (PageID = wpSelectTasks) or (PageID = wpFinished));
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if UpgradeInstallation and not WizardSilent and (CurPageID = wpReady) and not UpgradeStartPosted then begin
    { Inno 在窗口显示前强制停在 Ready；排队到显示后进入安装，不能同步 Click 或仅跳页。 }
    UpgradeStartPosted := PostMessage(WizardForm.NextButton.Handle, $00F5, 0, 0); { BM_CLICK }
    if UpgradeStartPosted then Log('Existing installation: queued automatic upgrade start.');
  end;
end;

function InstallationPathError(): String;
var Dir, DataDir, Previous: String;
begin
  Result := '';
  Dir := AddBackslash(ExpandFileName(WizardDirValue));
  DataDir := AddBackslash(ExpandConstant('{localappdata}\Mica'));
  if (CompareText(Copy(Dir, 1, Length(DataDir)), DataDir) = 0) or
     (CompareText(Copy(DataDir, 1, Length(Dir)), Dir) = 0) then
    Result := 'Choose a dedicated program folder outside Mica user data. / 请选择独立程序目录，不能覆盖 Mica 用户数据目录。';
  if RegQueryStringValue(HKCU, 'Software\Mica\Installation', 'Path', Previous) and
     (CompareText(AddBackslash(Previous), Dir) <> 0) then
    Result := 'To move Mica, uninstall the existing copy first. Your notes and settings will be kept. / 更换目录请先卸载旧版，笔记和设置会保留。';
end;

function WebViewInstalled(): Boolean;
var Version: String;
begin
  Result := (RegQueryStringValue(HKLM32, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', Version)
    and (Version <> '') and (Version <> '0.0.0.0'));
  if not Result then
    Result := (RegQueryStringValue(HKCU, 'Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', Version)
      and (Version <> '') and (Version <> '0.0.0.0'));
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var Code: Integer;
begin
  Result := InstallationPathError();
  if Result <> '' then exit;
  if WebViewInstalled() then exit;
  if MsgBox('Mica requires Microsoft WebView2 Runtime. Download and install it now? / Mica 需要 WebView2 运行时，是否现在联网安装？', mbConfirmation, MB_YESNO) <> IDYES then begin
    Result := 'Please install WebView2 Runtime before continuing. / 请安装 WebView2 运行时后重试。';
    exit;
  end;
  ExtractTemporaryFile('MicrosoftEdgeWebview2Setup.exe');
  if not Exec(ExpandConstant('{tmp}\MicrosoftEdgeWebview2Setup.exe'), '/silent /install', '', SW_SHOW, ewWaitUntilTerminated, Code) then
    Result := 'Could not start WebView2 installer. / 无法启动 WebView2 安装程序。'
  else if not WebViewInstalled() then
    Result := 'WebView2 installation failed. Check your network and retry. / 运行时安装失败，请检查网络后重试。';
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var Error: String;
begin
  Result := True;
  if CurPageID <> wpSelectDir then exit;
  Error := InstallationPathError();
  if Error <> '' then begin
    MsgBox(Error, mbError, MB_OK);
    Result := False;
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var Options: String; Code: Integer;
begin
  if CurStep <> ssPostInstall then exit;
  Options := WizardSelectedTasks(False) + ',desktopicon';
  if WizardIsTaskSelected('newmd') and not WizardIsTaskSelected('associate') then Options := Options + ',associate';
  if not Exec(ExpandConstant('{app}\Mica.exe'), '--configure-shell "' + Options + '"', '', SW_HIDE, ewWaitUntilTerminated, Code) then
    MsgBox('Could not configure shell integration. / 无法配置系统集成，可在 Mica 设置中重试。', mbError, MB_OK)
  else if Code <> 0 then
    MsgBox('Shell integration failed. / 系统集成失败，可在 Mica 设置中重试。', mbError, MB_OK);
end;
