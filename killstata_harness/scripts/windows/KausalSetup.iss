; Kausal Windows Graphical Setup Wizard (Inno Setup 6)
; Compiles Kausal-Setup-x64.exe from a verified Kausal-win-x64 release directory.
; Supports custom install drive/folder selection, desktop/start-menu shortcuts,
; standard Windows Add/Remove Programs uninstall (preserving user data in ~/.kausal-app),
; and clean silent install/uninstall smoke testing on Windows CI.

#ifndef MyAppVersion
  #define MyAppVersion "0.2.19"
#endif
#ifndef SourceDir
  #define SourceDir "..\..\.cache\releases\Kausal-win-x64\extracted"
#endif
#ifndef OutputDir
  #define OutputDir "..\..\.cache\releases\Kausal-win-x64"
#endif
#ifndef RepoRoot
  #define RepoRoot "..\..\.."
#endif

#define MyAppName "Kausal"
#define MyAppPublisher "Kausal Open Source"
#define MyAppURL "https://github.com/dean-create/Kausal"
#define MyAppExeName "Kausal.exe"

[Setup]
AppId={{8F6C6B9D-2E43-4F27-9D5E-9A7C4C0E7B21}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}/issues
AppUpdatesURL={#MyAppURL}/releases
DefaultDirName={autopf}\{#MyAppName}
UsePreviousAppDir=yes
DisableDirPage=no
DirExistsWarning=auto
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
AllowNoIcons=yes
LicenseFile={#RepoRoot}\LICENSE
OutputDir={#OutputDir}
OutputBaseFilename=Kausal-Setup-x64
SetupIconFile={#RepoRoot}\killstata_harness\apps\web\public\favicon.ico
UninstallDisplayIcon={app}\{#MyAppExeName}
UninstallDisplayName={#MyAppName} {#MyAppVersion}
Compression=lzma2/fast
SolidCompression=no
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
CloseApplications=yes
RestartApplications=no
ChangesEnvironment=no

[Languages]
Name: "default"; MessagesFile: "compiler:Default.isl"

[Messages]
WelcomeLabel1=欢迎安装 [name]
WelcomeLabel2=本向导将把 [name/ver]（离线完整版，内置 Python 3.12 与全部计量引擎）安装到您的电脑中。%n%n您可以在下一步自由选择安装到 C 盘、D 盘或其他任意磁盘目录；研究数据始终独立保存在用户目录，卸载或升级不会删除您的数据。
SelectDirLabel3=安装程序将把 [name] 安装到以下文件夹（可直接点击“浏览”选择 D 盘等其他磁盘）。
SelectDirBrowseLabel=若要继续，请点击“下一步”。如需更改安装盘符或文件夹，请点击“浏览”。
FinishedHeadingLabel=[name] 安装完成
FinishedLabelNoIcons=[name] 已成功安装到您的电脑。
FinishedLabel=[name] 已成功安装到您的电脑。您可以通过桌面或开始菜单快捷方式随时启动。

[CustomMessages]
CreateDesktopIcon=创建桌面快捷方式（推荐）
LaunchAfterInstall=安装完成后立即启动 Kausal
StartMenuFallback=Kausal（备用终端启动）
StartMenuRepair=修复启动锁
UninstallLink=卸载 Kausal

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "附加任务："

[InstallDelete]
Type: filesandordirs; Name: "{app}\apps"
Type: filesandordirs; Name: "{app}\config"
Type: filesandordirs; Name: "{app}\engine"
Type: filesandordirs; Name: "{app}\skills"
Type: filesandordirs; Name: "{app}\licenses"
Type: filesandordirs; Name: "{app}\runtime"
Type: filesandordirs; Name: "{app}\.cache"
Type: files; Name: "{app}\release-manifest.json"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#MyAppName}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\{#MyAppExeName}"
Name: "{autoprograms}\{#MyAppName}\{cm:StartMenuFallback}"; Filename: "{app}\start.bat"; WorkingDir: "{app}"; IconFilename: "{app}\{#MyAppExeName}"
Name: "{autoprograms}\{#MyAppName}\{cm:StartMenuRepair}"; Filename: "{app}\{#MyAppExeName}"; Parameters: "repair"; WorkingDir: "{app}"; IconFilename: "{app}\{#MyAppExeName}"
Name: "{autoprograms}\{#MyAppName}\{cm:UninstallLink}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchAfterInstall}"; WorkingDir: "{app}"; Flags: nowait postinstall skipifsilent
