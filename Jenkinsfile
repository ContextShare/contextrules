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
        sh 'bash lib/ci/publish-component.sh contextrules'
      }
    }
  }
}
