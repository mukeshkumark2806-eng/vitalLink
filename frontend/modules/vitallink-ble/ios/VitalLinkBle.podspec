Pod::Spec.new do |s|
  s.name           = 'VitalLinkBle'
  s.version        = '1.0.0'
  s.summary        = 'Native CoreBluetooth BLE telemetry module for VitalLink'
  s.description    = 'Bluetooth Low Energy GATT scanner and subscriber for ESP32 wristband telemetry.'
  s.license        = 'MIT'
  s.author         = 'VitalLink'
  s.homepage       = 'https://vitallink.local'
  s.platforms      = {
    :ios => '16.4'
  }
  s.swift_version  = '5.9'
  s.source         = { :path => '.' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'CoreBluetooth'

  s.source_files = "**/*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES'
  }
end
