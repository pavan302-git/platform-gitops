{{- /* One application from this repository. Takes its name, its namespace and, if it has any, its own settings for Helm. */ -}}
{{- define "application" -}}
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: {{ .name }}
  namespace: argocd
  annotations:
    # Kubernetes itself says what would change. Otherwise every value that it fills in looks like a difference.
    argocd.argoproj.io/compare-options: ServerSideDiff=true
spec:
  project: notes-api
  source:
    repoURL: https://github.com/pavan302-git/platform-gitops.git
    targetRevision: main
    path: cluster/{{ .name }}
    {{- with .helm }}
    helm:
      {{- toYaml . | nindent 6 }}
    {{- end }}
  destination:
    server: https://kubernetes.default.svc
    namespace: {{ .namespace }}
  syncPolicy:
    automated:
      prune: true
      selfHeal: false # after a failure it stays as it is, so that a human can look at it
    retry:
      limit: 2
      backoff:
        duration: 10s
        factor: 2
        maxDuration: 1m
    syncOptions:
      - ServerSideApply=true # some definitions are too large for the other way
{{- end }}
