{{- define "backup.resticEnv" -}}
- {name: HOME, value: /tmp}
- {name: AWS_DEFAULT_REGION, value: auto}
{{- range list "AWS_ACCESS_KEY_ID" "AWS_SECRET_ACCESS_KEY" "RESTIC_PASSWORD" "RESTIC_REPOSITORY" }}
- name: {{ . }}
  valueFrom:
    secretKeyRef: {name: cloudlab-backup, key: {{ . }}}
{{- end }}
{{- end -}}
