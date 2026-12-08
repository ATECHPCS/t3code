Pod::Spec.new do |s|
  s.name           = 'T3Siri'
  s.version        = '1.0.0'
  s.summary        = 'Siri, notification-action and Live Activity bridge for T3 Code fork builds.'
  s.description    = 'Caches the threads waiting on the user and hands Siri requests to the JS app.'
  s.author         = 'T3 Tools'
  s.homepage       = 'https://t3tools.com'
  s.platforms      = {
    :ios => '18.0',
  }
  s.source         = { :path => '.' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.dependency 'ExpoNotifications'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }
  s.source_files = '**/*.{h,m,mm,swift,hpp,cpp}'
end
