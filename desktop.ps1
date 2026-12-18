# Windows Accessibility API only. No global input, clipboard, focus changes or screen coordinates.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
function Reply($result) {
  [Console]::WriteLine((ConvertTo-Json -InputObject $result -Compress -Depth 5))
  exit 0
}
function Fail([string]$why) { Reply @{ok=$false;error=$why} }
try {
  $r = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine())) | ConvertFrom-Json
  Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
  $A = [Windows.Automation.AutomationElement]
  $T = [Windows.Automation.ControlType]
  $invoke = [Windows.Automation.InvokePattern]::Pattern
  $value = [Windows.Automation.ValuePattern]::Pattern
  $scope = [Windows.Automation.TreeScope]::Descendants
  function WindowsFor($names) {
    Get-Process -Name $names -ErrorAction SilentlyContinue | Where-Object {
      $_.MainWindowHandle -ne 0 -and $_.SessionId -eq [Diagnostics.Process]::GetCurrentProcess().SessionId
    }
  }
  if ($r.action -eq 'probe') {
    $agents = @()
    foreach ($prop in $r.clients.PSObject.Properties) {
      if (@(WindowsFor $prop.Value).Count -eq 1) { $agents += $prop.Name }
    }
    Reply @{ok=$true;agents=$agents}
  }
  $processes = @(WindowsFor $r.processes)
  if ($r.fixturePid) { $processes = @($processes | Where-Object { $_.Id -eq $r.fixturePid -and $_.MainWindowTitle -eq "Home Agent Relay UI test" }) }
  if ($processes.Count -ne 1) { Fail 'Expected exactly one open client window' }
  $window = $A::FromHandle($processes[0].MainWindowHandle)
  function Controls($kind, $root = $window) {
    $cond = [Windows.Automation.PropertyCondition]::new($A::ControlTypeProperty,$kind)
    $root.FindAll($scope,$cond) | Where-Object { -not $_.Current.IsOffscreen }
  }
  function Buttons($regex) {
    Controls $T::Button | Where-Object { $_.Current.Name -match $regex -and $_.Current.IsEnabled }
  }
  function NewConversation {
    $buttons = @(Buttons '^(New chat|New conversation|New session|New task|新建任务|新聊天|新建对话|新对话|开启新对话|新建会话)(\s*[(（].*[)）])?$' | Where-Object {
      $_.GetCurrentPropertyValue($A::IsInvokePatternAvailableProperty)
    })
    # Kimi can expose two identically labelled New Task controls.
    # Invoke once, then require an independent destination before writing.
    $duplicate = $r.agent -eq 'kimi' -and $buttons.Count -eq 2 -and
      $buttons[0].Current.Name -match '^(新建任务|New task)$' -and
      $buttons[0].Current.Name -ceq $buttons[1].Current.Name
    if ($buttons.Count -ne 1 -and -not $duplicate) { Fail 'New conversation control unavailable or ambiguous' }
    $buttons[0].GetCurrentPattern($invoke).Invoke()
  }
  function Writable($control) {
    $pattern = $null
    return ($control.TryGetCurrentPattern($value,[ref]$pattern) -and -not $pattern.Current.IsReadOnly)
  }
  function Composers {
    $all = @(Controls $T::Edit) + @(Controls $T::Document)
    $all | Where-Object {
      $_.Current.IsEnabled -and -not $_.Current.IsPassword -and
      $_.Current.Name -notmatch 'Search|Find|搜索|查找' -and (Writable $_)
    }
  }
  function ComposerId($element) {
    $id = $element.GetRuntimeId() -join ':'
    if (-not $id) { Fail 'Cannot identify composer' }
    return $id
  }
  function SingleComposer {
    $edits = @(Composers)
    if ($edits.Count -ne 1) { Fail 'Expected a single accessible composer' }
    return $edits[0]
  }
  function Editor {
    $edit = SingleComposer
    $current = ComposerId $edit
    if ($previous -contains $current) { Fail 'New conversation did not replace the previous composer' }
    if ($target -and $target -ne $current) { Fail 'Target composer changed' }
    return $edit.GetCurrentPattern($value)
  }
  function Texts { @(Controls $T::Text | ForEach-Object { $_.Current.Name -split "\r?\n" }) }
  function IsBusy {
    return (@(Buttons '^(Stop|Stop generating|Stop response|Interrupt|停止|停止生成|停止响应|停止流式传输|停止任务|停止回答|中断)(\s.*)?$').Count -gt 0)
  }
  function Idle {
    if (IsBusy) { Fail 'The selected client is busy' }
  }
  function FullAccess {
    $buttons = @(Buttons '^(更改权限|Change permissions|Change permission mode)$')
    if ($buttons.Count -ne 1) { return $false }
    $pattern = $buttons[0].GetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern)
    if ($pattern.Current.ExpandCollapseState -ne 'Collapsed') { return $false }
    try {
      $pattern.Expand()
      Start-Sleep -Milliseconds 350
      $menus = @(Controls $T::Menu)
      if ($menus.Count -ne 1) { return $false }
      $all = @(Controls $T::MenuItem $menus[0])
      $items = @($all | Where-Object { $_.Current.Name -match '^(完全访问权限|Full access)' })
      if ($items.Count -ne 1) { return $false }
      $item = $items[0]
      $p = $null
      if ($item.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern,[ref]$p)) { return $p.Current.IsSelected }
      if ($item.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$p)) { return ($p.Current.ToggleState -eq 'On') }
      # On the Chinese Windows client only the selected permission has an image.
      $options = @($all | Where-Object { $_.Current.Name -match '^(请求批准|帮我批准|完全访问权限)' })
      if ($options.Count -ne 3) { return $false }
      $checked = @($options | Where-Object { @(Controls $T::Image $_).Count -gt 0 })
      return ($checked.Count -eq 1 -and $checked[0].Current.Name -match '^完全访问权限' -and @(Controls $T::Image $item).Count -eq 1)
    } finally {
      if ($pattern.Current.ExpandCollapseState -eq 'Expanded') {
        $pattern.Collapse()
        Start-Sleep -Milliseconds 300
      }
      if ($pattern.Current.ExpandCollapseState -eq 'Expanded' -and @(Controls $T::Menu).Count -eq 1) {
        # Dismiss only our own popup, never send a global key.
        Add-Type -Namespace Relay -Name Popup -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool PostMessage(System.IntPtr hwnd, uint msg, System.IntPtr wParam, System.IntPtr lParam);
'@
        $handle = $processes[0].MainWindowHandle
        if ($window.Current.NativeWindowHandle -ne $handle.ToInt32()) { throw 'Window changed' }
        [void][Relay.Popup]::PostMessage($handle,0x100,[IntPtr]27,[IntPtr]1)
        [void][Relay.Popup]::PostMessage($handle,0x101,[IntPtr]27,[IntPtr](-1073741823))
        Start-Sleep -Milliseconds 400
      }
      if ($pattern.Current.ExpandCollapseState -ne 'Collapsed' -or @(Controls $T::Menu).Count) { throw 'Menu remained open' }
    }
  }
  function CheckMode {
    if ($r.agent -eq 'codex') {
      $effort = if ($r.effort -eq 'high') { '(High|高)' } else { '(Persistent|持续)' }
      $model = @(Buttons ("^GPT-6\.3[ -]*Astra\s+" + $effort + "$"))
      if ($model.Count -ne 1) { Fail 'Check selected Codex model and reasoning effort' }
      if (-not (FullAccess)) { Fail 'Cannot confirm full access in the desktop client' }
    }
    if ($r.agent -eq 'claude' -and @(Buttons '^(Claude Code|Code|代码)$').Count -ne 1) { Fail 'Claude Code mode not confirmed' }
  }
  $tag = "HAR-$($r.id)"
  $start = "BEGIN-$($r.jobId)"
  $end = "END-$($r.jobId)"
  $result = @{ok=$true;id=$r.id;jobId=$r.jobId}
  if ($r.action -eq 'result') {
    $texts = @(Texts)
    $result.busy = IsBusy
    $i = [array]::IndexOf($texts,[string]$start)
    $j = [array]::IndexOf($texts,[string]$end)
    if ($i -ge 0 -and $j -gt ($i+1)) {
      $result.text = $texts[($i+1)..($j-1)] -join [Environment]::NewLine
    } else { $result.pending = $true }
    Reply $result
  }
  if ($r.action -notin 'new','follow') { Fail 'Unknown desktop action' }
  $previous = @()
  $target = $null
  function CleanValue([string]$text) {
    return ($text -replace '\r\n?',"`n" -replace '^[\s\u200B\uFEFF]+|[\s\u200B\uFEFF]+$','')
  }
  if ($r.action -eq 'new') {
    if ($r.agent -eq 'codex') {
      # Leave workspace creation to Desktop. Never accept a folder trust prompt.
      $link = 'codex://threads/new?prompt=' + $tag
      Start-Process -FilePath $link
    } else {
      # Observe identities only. Never write to, clear or stop the old conversation.
      $previous = @(Composers | ForEach-Object { ComposerId $_ })
      NewConversation
    }
    Start-Sleep -Milliseconds 1700
  } else {
    # A different indexed Codex thread may keep running in the background.
    # Never touch its composer or interrupt it. Check the destination below.
    $switchThread = $r.agent -eq 'codex' -and $r.nativeId -and -not ((Texts) -match ([regex]::Escape($tag)))
    if (-not $switchThread) { Idle }
    if (CleanValue (Editor).Current.Value) { Fail 'Existing draft left intact' }
    if ($switchThread) {
      Start-Process -FilePath ("codex://threads/" + $r.nativeId)
      Start-Sleep -Milliseconds 1700
    }
  }
  Idle
  $target = ComposerId (SingleComposer)
  $editor = Editor
  $expected = if ($r.action -eq 'new' -and $r.agent -eq 'codex') { $tag } else { '' }
  if ((CleanValue $editor.Current.Value) -cne $expected) { Fail 'Cannot confirm the new composer' }
  if ($r.action -eq 'follow' -and -not ((Texts) -match ([regex]::Escape($tag)))) { Fail 'Reopen the matching client conversation before continuing' }
  CheckMode
  Idle
  $editor = Editor
  if ((CleanValue $editor.Current.Value) -cne $expected) { Fail 'Draft changed while checking settings' }
  $body = "$tag $($r.topic)`n$($r.message)`n`nPlease put $start and $end on separate lines before and after your final answer. Do not use Markdown for these two lines."
  if ($r.action -eq 'new' -and $r.agent -ne 'codex' -and ((Texts) -match 'HAR-[a-f0-9-]{36}')) { Fail 'Previous conversation still visible' }
  $editor.SetValue($body)
  Start-Sleep -Milliseconds 400
  Idle
  if ((CleanValue (Editor).Current.Value) -cne (CleanValue $body)) { Fail 'Composer did not accept message' }
  $send = @(Buttons '^(Send|Send message|Submit|发送|发送消息|提交)(\s*[(（].*[)）])?$')
  if ($send.Count -ne 1 -or (CleanValue (Editor).Current.Value) -cne (CleanValue $body)) { Fail 'Cannot confirm send control or draft' }
  $send[0].GetCurrentPattern($invoke).Invoke()
  $result.submitted=$true
  Reply $result
} catch { Fail ("Desktop controls unavailable at line " + $_.InvocationInfo.ScriptLineNumber) }
