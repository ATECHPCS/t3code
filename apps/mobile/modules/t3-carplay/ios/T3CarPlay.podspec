Pod::Spec.new do |s|
  s.name           = 'T3CarPlay'
  s.version        = '1.0.0'
  s.summary        = 'CarPlay voice screen for T3 Code mobile fork builds.'
  s.description    = 'CarPlay voice control and thread list templates, speech output and on-device speech capture.'
  s.author         = 'T3 Tools'
  s.homepage       = 'https://t3tools.com'
  s.platforms      = {
    :ios => '18.0',
  }
  s.source         = { :path => '.' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'AVFoundation', 'CarPlay', 'Speech'
  # iOS 26 only; weak so the app still launches on older iOS.
  s.weak_frameworks = 'FoundationModels'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }
  s.source_files = '**/*.{h,m,mm,swift,hpp,cpp}'
end
