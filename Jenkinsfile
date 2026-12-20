pipeline {
  agent { label 'local-docker' }
  options {
    timestamps()
    disableConcurrentBuilds()
    skipDefaultCheckout(true)
    timeout(time: 10, unit: 'MINUTES')
    buildDiscarder(logRotator(numToKeepStr: '20'))
  }
  triggers { githubPush() }
  stages {
    stage('Checkout main') {
      steps {
        deleteDir()
        script {
          if (!isUnix()) { error('Linux Jenkins worker required.') }
          def revision = checkout scm
          env.GIT_COMMIT = revision.GIT_COMMIT
          sh 'git submodule update --init --checkout -- lib && bash lib/ci/check-pin.sh'
          echo "SCM revision ${env.GIT_COMMIT}, GitHub push causes: ${currentBuild.getBuildCauses('com.cloudbees.jenkins.GitHubPushCause').size()}"
        }
      }
    }
    stage('Offline tests and package') {
      steps { sh 'bash ci/verify.sh' }
    }
    stage('Publish verified package') {
      steps {
        archiveArtifacts artifacts: 'dist/*.tgz,dist/SHA256SUMS,dist/source.json', fingerprint: true
        sh '''
          set -eu
          umask 077
          name=contextrules
          test "$JOB_NAME" = "$name"
          test "$(git ls-remote --exit-code origin refs/heads/main | cut -f1)" = "$GIT_COMMIT"
          root="/var/lib/jenkins/pcp-packages/$name"
          mkdir -p "$root"
          dest="$root/$GIT_COMMIT"
          tmp=$(mktemp -d "$root/.publish-XXXXXXXX")
          trap 'rm -rf -- "$tmp"' EXIT
          cp dist/*.tgz dist/source.json dist/SHA256SUMS "$tmp/"
          (cd "$tmp" && sha256sum -c SHA256SUMS)
          if test -d "$dest"; then
            cmp "$tmp/SHA256SUMS" "$dest/SHA256SUMS"
            (cd "$dest" && sha256sum -c SHA256SUMS)
          else
            mv -T "$tmp" "$dest"
          fi
          echo "Published $name@$GIT_COMMIT for the core upstream trigger"
        '''
      }
    }
  }
}
