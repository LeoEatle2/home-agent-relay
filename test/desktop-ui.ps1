# Local Windows Forms fixture. This never opens a real chat or sends a network request.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Home Agent Relay UI test'
$form.Width = 700
$form.Height = 540
function Control([string]$type,[string]$title,[int]$y) {
  $c = New-Object ("System.Windows.Forms." + $type)
  $c.Text = $title
  $c.SetBounds(10,$y,640,35)
  $form.Controls.Add($c)
  return $c
}
$new = Control Button 'New chat' 10
$box = Control TextBox '' 55
$box.AccessibleName = 'Message'
$box.Multiline = $true
$box.Height = 130
$send = Control Button 'Send' 200
$first = Control Label 'First' 245
$reply = Control Label 'Response' 290
$last = Control Label 'Last' 335
$tag = Control Label 'No conversation' 380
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
$form.Add_Shown({ [Console]::WriteLine("ready") })
[void]$form.ShowDialog()
