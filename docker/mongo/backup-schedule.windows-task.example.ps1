# Example: register a Windows Scheduled Task for hardened MongoDB backups.
# Run in an elevated PowerShell after reviewing paths/credentials.
# The task runs as the current user; ensure the account has Docker access and repo read access.

$repo = "C:\dev\upwork"
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -Command `"cd '$repo'; node backend/scripts/mongo-prod-backup.mjs --out '$repo\backups\cpmis' --retain-days 30 --retain-count 60 >> '$repo\backups\backup-task.log' 2>&1`""
$trigger = New-ScheduledTaskTrigger -Daily -At 2:15am
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName "CPMIS MongoDB Backup" -Action $action -Trigger $trigger -Settings $settings -Description "CPMIS hardened MongoDB backup (verify artifacts and monitor backup-task.log/backup-last-result.json)"
