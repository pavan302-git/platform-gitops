{{- /* What all containers here have in common. */ -}}
{{- define "pod.security" -}}
automountServiceAccountToken: false # none of them talks to Kubernetes. The role in AWS comes with a token of its own
securityContext:
  runAsNonRoot: true
  runAsUser: 1000
  runAsGroup: 1000
  seccompProfile: { type: RuntimeDefault }
{{- end }}

{{- define "container.security" -}}
securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities: { drop: [ALL] }
{{- end }}

{{- /* Takes the values and the name of the version: "version" or "before". */ -}}
{{- define "image" -}}
{{- $version := index .values .name -}}
{{- if not (regexMatch "^[0-9a-f]{40}$" $version) }}{{ fail "version.yaml must contain two full commit ids" }}{{ end -}}
{{ required "registry is missing" .values.registry }}:{{ $version }}
{{- end }}
