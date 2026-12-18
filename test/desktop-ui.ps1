# Local WPF fixture. This never opens a real chat or sends a network request.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
$form = New-Object System.Windows.Window
$form.Title = 'Home Agent Relay UI test'
$form.Width = 700
$form.Height = 540
$panel = New-Object System.Windows.Controls.StackPanel
$form.Content = $panel
function Control([string]$type,[string]$title) {
  $c = New-Object ("System.Windows.Controls." + $type)
  if ($type -eq "Button") { $c.Content = $title } else { $c.Text = $title }
  $c.Height = 35
  [void]$panel.Children.Add($c)
  return $c
}
$new = Control Button 'New chat'
$box = Control TextBox ''
[System.Windows.Automation.AutomationProperties]::SetName($box, 'Message')
$box.AcceptsReturn = $true
$box.Height = 130
$send = Control Button 'Send'
$first = Control TextBlock 'First'
$reply = Control TextBlock 'Response'
$last = Control TextBlock 'Last'
$tag = Control TextBlock 'No conversation'
$script:turn = 0
$new.Add_Click({$script:turn=0; $tag.Text='New conversation'})
$send.Add_Click({
  if ($box.Text -notmatch '(HAR-[a-f0-9-]+)') { return }
  $tag.Text = $Matches[1]
  if ($box.Text -notmatch '(BEGIN-[a-f0-9-]+) and (END-[a-f0-9-]+)') { return }
  $script:turn++
  $first.Text=$Matches[1]
  $reply.Text="client-turn-$script:turn"
  $last.Text=$Matches[2]
  $box.Clear()
})
$form.Add_ContentRendered({ [Console]::WriteLine("ready") })
[void]$form.ShowDialog()
