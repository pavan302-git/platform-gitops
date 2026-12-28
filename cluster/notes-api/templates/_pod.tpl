{{- /* What the migrations and the app have in common: the same image, the same limits, the same way to the database. */ -}}
{{- define "pod.security" -}}
automountServiceAccountToken: false # neither of them talks to Kubernetes
securityContext:
  runAsNonRoot: true
  runAsUser: 1000
  runAsGroup: 1000
  seccompProfile: { type: RuntimeDefault }
volumes:
  - name: database-certificate
    configMap: { name: database-certificate }
{{- end }}

{{- define "container.common" -}}
{{- if not (regexMatch "^[0-9a-f]{40}$" .Values.version) }}{{ fail "version.yaml must contain a full commit id" }}{{ end -}}
image: {{ required "registry is missing" .Values.registry }}:{{ .Values.version }}
securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities: { drop: [ALL] }
volumeMounts:
  - name: database-certificate
    mountPath: /etc/database
    readOnly: true
{{- end }}

{{- define "database.url" -}}
- name: DATABASE_URL
  valueFrom:
    secretKeyRef: { name: database, key: url }
{{- end }}
