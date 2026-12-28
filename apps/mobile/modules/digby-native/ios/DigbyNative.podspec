Pod::Spec.new do |s|
  s.name             = 'DigbyNative'
  s.version          = '1.0.3'
  s.summary          = 'Digby local native iOS module (WKWebView agentic browser, screen keep-awake, ActivityKit Live Activities)'
  s.description      = 'Native Safari/WebKit in-app browser view and Live Activity bridge for the Digby iOS app.'
  s.license          = 'MIT'
  s.author           = 'Digby'
  s.homepage         = 'https://digby.ai'
  s.platforms        = { :ios => '17.0' }
  s.swift_version    = '5.9'
  s.source           = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks       = 'WebKit', 'UIKit'
  s.weak_frameworks  = 'ActivityKit'

  s.source_files = "**/*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
