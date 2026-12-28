{{- /* What the migrations and the app have in common: the same image, the same limits, the same way to the database. The program that sends requests only shares the rights. */ -}}
{{- define "pod.security" -}}
automountServiceAccountToken: false # none of them talks to Kubernetes
securityContext:
  runAsNonRoot: true
  runAsUser: 1000
  runAsGroup: 1000
  seccompProfile: { type: RuntimeDefault }
{{- end }}

{{- define "pod.certificate" -}}
volumes:
  - name: database-certificate
    configMap: { name: database-certificate }
{{- end }}

{{- define "container.security" -}}
securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities: { drop: [ALL] }
{{- end }}

{{- define "container.common" -}}
{{- if not (regexMatch "^[0-9a-f]{40}$" .Values.version) }}{{ fail "version.yaml must contain a full commit id" }}{{ end -}}
image: {{ required "registry is missing" .Values.registry }}:{{ .Values.version }}
{{ include "container.security" . }}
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

{{- /* A step that asks Prometheus about the new version. Takes how many requests it must have had. */ -}}
{{- define "analysis" -}}
templates:
  - templateName: new-version
args:
  - name: new-version
    valueFrom: { podTemplateHashValue: Latest }
  - name: at-least
    value: {{ . | quote }}
{{- end }}

{{- /* One question. Without an answer it is asked again after 10 seconds, 3 times in all. Then it counts as bad. */ -}}
{{- define "prometheus" -}}
count: 1
failureLimit: 0
consecutiveErrorLimit: 2
provider:
  prometheus:
    address: http://prometheus.prometheus:9090
    timeout: 10
    query: {{ . | quote }}
{{- end }}
